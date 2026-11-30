import "server-only";
import nodemailer from "nodemailer";
import { z } from "zod";
import { all, run } from "./db";
import { decryptSecret, encryptSecret } from "./secrets";

/**
 * Notifications for new contact messages – SMTP, JMAP (RFC 8620/8621) or a webhook.
 * Settings live server-side in the `system` table; credentials are encrypted
 * (see secrets.ts) and never returned to the browser.
 */

const email = z.union([z.literal(""), z.email().max(200)]);
const httpUrl = z.union([z.literal(""), z.string().max(500).regex(/^https?:\/\//i, "must start with http(s)://")]);

export const mailSettingsSchema = z.object({
  provider: z.enum(["none", "smtp", "jmap", "webhook"]),
  to: email,
  fromName: z.string().max(100),
  fromEmail: email,
  subjectPrefix: z.string().max(60),
  smtp: z.object({
    host: z.string().max(200),
    port: z.number().int().min(1).max(65535),
    security: z.enum(["tls", "starttls", "none"]),
    user: z.string().max(200),
  }),
  jmap: z.object({
    sessionUrl: httpUrl,
    authType: z.enum(["bearer", "basic"]),
    user: z.string().max(200),
    identityEmail: email,
  }),
  webhook: z.object({
    url: httpUrl,
    format: z.enum(["json", "ntfy", "discord", "slack"]),
  }),
});
export type MailSettings = z.infer<typeof mailSettingsSchema>;

const SECRET_KEYS = ["smtpPassword", "jmapToken", "webhookToken"] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];

const DEFAULTS: MailSettings = {
  provider: "none",
  to: "",
  fromName: "",
  fromEmail: "",
  subjectPrefix: "[Homepage]",
  smtp: { host: "", port: 587, security: "starttls", user: "" },
  jmap: { sessionUrl: "", authType: "bearer", user: "", identityEmail: "" },
  webhook: { url: "", format: "json" },
};

async function readRaw(): Promise<{ settings: MailSettings; secrets: Partial<Record<SecretKey, string>> }> {
  const rows = await all<{ key: string; value: string }>("SELECT key, value FROM system WHERE key IN ('mail', 'mail_secrets')");
  let settings = DEFAULTS;
  let secrets: Partial<Record<SecretKey, string>> = {};
  for (const r of rows) {
    try {
      if (r.key === "mail") {
        const v = JSON.parse(r.value);
        settings = mailSettingsSchema.parse({ ...DEFAULTS, ...v, smtp: { ...DEFAULTS.smtp, ...v.smtp }, jmap: { ...DEFAULTS.jmap, ...v.jmap }, webhook: { ...DEFAULTS.webhook, ...v.webhook } });
      } else secrets = JSON.parse(r.value);
    } catch {
      /* fall back to defaults */
    }
  }
  return { settings, secrets };
}

/** Public view for the admin UI: settings + which secrets are set (never their values). */
export async function getMailSettings() {
  const { settings, secrets } = await readRaw();
  return { settings, secretsSet: Object.fromEntries(SECRET_KEYS.map((k) => [k, !!secrets[k]])) as Record<SecretKey, boolean> };
}

/** Secrets: string = set new value, null = remove, undefined = keep. */
export async function updateMailSettings(settings: MailSettings, secretPatch: Partial<Record<SecretKey, string | null>>) {
  const { secrets } = await readRaw();
  const next = { ...secrets };
  for (const k of SECRET_KEYS) {
    const v = secretPatch[k];
    if (v === null) delete next[k];
    else if (typeof v === "string" && v.length) next[k] = encryptSecret(v.slice(0, 2000));
  }
  await run("INSERT OR REPLACE INTO system (key, value) VALUES ('mail', ?)", [JSON.stringify(mailSettingsSchema.parse(settings))]);
  await run("INSERT OR REPLACE INTO system (key, value) VALUES ('mail_secrets', ?)", [JSON.stringify(next)]);
  return getMailSettings();
}

/* ------------------------------------------------------------------ */

export interface ContactNotification {
  name: string;
  email: string;
  subject: string;
  message: string;
  createdAt: number;
  adminUrl?: string;
}

const oneLine = (s: string) => s.replace(/[\r\n\t]+/g, " ").trim();

function compose(s: MailSettings, m: ContactNotification) {
  const subject = oneLine(`${s.subjectPrefix ? `${s.subjectPrefix} ` : ""}${m.subject || "Neue Nachricht / New message"} – ${m.name}`).slice(0, 200);
  const text = [
    `Name:    ${oneLine(m.name)}`,
    `E-Mail:  ${oneLine(m.email)}`,
    m.subject ? `Betreff: ${oneLine(m.subject)}` : null,
    `Datum:   ${new Date(m.createdAt).toISOString().replace("T", " ").slice(0, 16)} UTC`,
    "",
    m.message,
    "",
    "—",
    m.adminUrl ? `Posteingang / Inbox: ${m.adminUrl}` : "Gesendet über das Kontaktformular deiner Homepage.",
  ]
    .filter((l) => l !== null)
    .join("\n");
  return { subject, text };
}

async function withTimeout<T>(p: (signal: AbortSignal) => Promise<T>, ms = 12_000): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await p(ctrl.signal);
  } finally {
    clearTimeout(t);
  }
}

async function sendSmtp(s: MailSettings, pass: string | undefined, m: ContactNotification) {
  if (!s.smtp.host || !s.to || !s.fromEmail) throw new Error("SMTP: host, sender and recipient are required");
  const transport = nodemailer.createTransport({
    host: s.smtp.host,
    port: s.smtp.port,
    secure: s.smtp.security === "tls",
    requireTLS: s.smtp.security === "starttls",
    ignoreTLS: s.smtp.security === "none",
    auth: s.smtp.user ? { user: s.smtp.user, pass: pass ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  const { subject, text } = compose(s, m);
  await transport.sendMail({
    from: { name: oneLine(s.fromName || "Homepage"), address: s.fromEmail },
    to: s.to,
    replyTo: m.email ? { name: oneLine(m.name), address: m.email } : undefined,
    subject,
    text,
  });
}

type JmapResponse = { methodResponses: [string, Record<string, unknown>, string][] };

async function sendJmap(s: MailSettings, token: string | undefined, m: ContactNotification) {
  if (!s.jmap.sessionUrl || !token || !s.to) throw new Error("JMAP: session URL, token and recipient are required");
  const auth = s.jmap.authType === "basic" ? `Basic ${Buffer.from(`${s.jmap.user}:${token}`).toString("base64")}` : `Bearer ${token}`;
  return withTimeout(async (signal) => {
    const headers = { authorization: auth, "content-type": "application/json", accept: "application/json" };
    const sres = await fetch(s.jmap.sessionUrl, { headers, signal });
    if (!sres.ok) throw new Error(`JMAP session: HTTP ${sres.status}`);
    const session = (await sres.json()) as { apiUrl: string; primaryAccounts: Record<string, string> };
    const accountId = session.primaryAccounts?.["urn:ietf:params:jmap:submission"] ?? session.primaryAccounts?.["urn:ietf:params:jmap:mail"];
    if (!session.apiUrl || !accountId) throw new Error("JMAP: no mail/submission account in session");
    const using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
    const call = async (methodCalls: unknown[]) => {
      const r = await fetch(session.apiUrl, { method: "POST", headers, signal, body: JSON.stringify({ using, methodCalls }) });
      if (!r.ok) throw new Error(`JMAP API: HTTP ${r.status}`);
      return (await r.json()) as JmapResponse;
    };
    const first = await call([
      ["Identity/get", { accountId }, "i"],
      ["Mailbox/get", { accountId, properties: ["role", "name"] }, "m"],
    ]);
    const identities = (first.methodResponses.find((x) => x[0] === "Identity/get")?.[1].list ?? []) as { id: string; email: string; name?: string }[];
    const mailboxes = (first.methodResponses.find((x) => x[0] === "Mailbox/get")?.[1].list ?? []) as { id: string; role: string | null }[];
    const want = (s.jmap.identityEmail || s.fromEmail).toLowerCase();
    const identity = identities.find((i) => i.email.toLowerCase() === want) ?? identities[0];
    const drafts = mailboxes.find((b) => b.role === "drafts");
    const sent = mailboxes.find((b) => b.role === "sent");
    if (!identity) throw new Error("JMAP: no sending identity available");
    if (!drafts) throw new Error("JMAP: no Drafts mailbox");
    const { subject, text } = compose(s, m);
    const update: Record<string, unknown> = { [`mailboxIds/${drafts.id}`]: null, "keywords/$draft": null };
    if (sent) update[`mailboxIds/${sent.id}`] = true;
    const res = await call([
      [
        "Email/set",
        {
          accountId,
          create: {
            msg: {
              mailboxIds: { [drafts.id]: true },
              keywords: { $draft: true, $seen: true },
              from: [{ name: oneLine(s.fromName || identity.name || "Homepage"), email: identity.email }],
              to: [{ email: s.to }],
              ...(m.email ? { replyTo: [{ name: oneLine(m.name), email: m.email }] } : {}),
              subject,
              bodyValues: { body: { value: text } },
              textBody: [{ partId: "body", type: "text/plain" }],
            },
          },
        },
        "e",
      ],
      ["EmailSubmission/set", { accountId, create: { sub: { emailId: "#msg", identityId: identity.id } }, onSuccessUpdateEmail: { "#sub": update } }, "s"],
    ]);
    for (const [name, args] of res.methodResponses) {
      if (name === "error") throw new Error(`JMAP: ${String((args as { type?: string }).type)}`);
      const notCreated = (args as { notCreated?: Record<string, { type?: string; description?: string }> }).notCreated;
      if (notCreated && Object.keys(notCreated).length) {
        const e = Object.values(notCreated)[0];
        throw new Error(`JMAP ${name}: ${e.type}${e.description ? ` – ${e.description}` : ""}`);
      }
    }
  });
}

async function sendWebhook(s: MailSettings, token: string | undefined, m: ContactNotification) {
  if (!s.webhook.url) throw new Error("Webhook URL is required");
  const { subject, text } = compose(s, m);
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const target = new URL(s.webhook.url);
  let body: string;
  switch (s.webhook.format) {
    case "ntfy":
      // Title/tags as query parameters – unlike headers they may contain UTF-8 (umlauts).
      target.searchParams.set("title", subject);
      target.searchParams.set("tags", "email");
      body = text;
      break;
    case "discord":
      headers["content-type"] = "application/json";
      body = JSON.stringify({ content: `**${subject}**\n${text}`.slice(0, 1990), allowed_mentions: { parse: [] } });
      break;
    case "slack":
      headers["content-type"] = "application/json";
      body = JSON.stringify({ text: `*${subject}*\n${text}`.slice(0, 3900) });
      break;
    default:
      headers["content-type"] = "application/json";
      body = JSON.stringify({ event: "contact.message", subject, name: m.name, email: m.email, messageSubject: m.subject, message: m.message, createdAt: new Date(m.createdAt).toISOString() });
  }
  await withTimeout(async (signal) => {
    const r = await fetch(target, { method: "POST", headers, body, signal });
    if (!r.ok) throw new Error(`Webhook: HTTP ${r.status}`);
  });
}

/** Sends a notification with the stored settings. Returns false when no provider is configured. */
export async function notifyContact(m: ContactNotification): Promise<boolean> {
  const { settings: s, secrets } = await readRaw();
  if (s.provider === "none") return false;
  const secret = (k: SecretKey) => (secrets[k] ? decryptSecret(secrets[k]!) : undefined);
  if (s.provider === "smtp") await sendSmtp(s, secret("smtpPassword"), m);
  else if (s.provider === "jmap") await sendJmap(s, secret("jmapToken"), m);
  else await sendWebhook(s, secret("webhookToken"), m);
  return true;
}
