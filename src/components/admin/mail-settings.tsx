"use client";

import { Check, KeyRound, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocale } from "@/hooks/use-i18n";
import { api, ApiError } from "@/lib/api";
import { bi } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/input";
import { Badge, Section, Segmented, Spinner } from "@/components/ui/misc";
import { toast } from "@/components/ui/toast";

type Provider = "none" | "smtp" | "jmap" | "webhook";
interface MailSettings {
  provider: Provider;
  to: string;
  fromName: string;
  fromEmail: string;
  subjectPrefix: string;
  smtp: { host: string; port: number; security: "tls" | "starttls" | "none"; user: string };
  jmap: { sessionUrl: string; authType: "bearer" | "basic"; user: string; identityEmail: string };
  webhook: { url: string; format: "json" | "ntfy" | "discord" | "slack" };
}
type SecretKey = "smtpPassword" | "jmapToken" | "webhookToken";

/** Write-only secret input: shows whether a value is stored, never the value itself. */
function SecretInput({ id, label, isSet, value, onChange, onClear, locale }: { id: string; label: string; isSet: boolean; value: string | null | undefined; onChange: (v: string) => void; onClear: () => void; locale: "de" | "en" }) {
  const cleared = value === null;
  return (
    <Field
      label={label}
      htmlFor={id}
      help={
        cleared
          ? bi(locale, "Wird beim Speichern entfernt.", "Will be removed on save.")
          : isSet
            ? bi(locale, "Gespeichert (verschlüsselt). Leer lassen, um es beizubehalten.", "Stored (encrypted). Leave empty to keep it.")
            : bi(locale, "Wird verschlüsselt gespeichert und nie wieder angezeigt.", "Stored encrypted and never shown again.")
      }
    >
      <div className="flex gap-2">
        <Input id={id} type="password" autoComplete="new-password" value={value ?? ""} placeholder={isSet && !cleared ? "••••••••" : ""} onChange={(e) => onChange(e.target.value)} />
        {isSet && !cleared && (
          <Button variant="ghost" onClick={onClear}>
            {bi(locale, "Entfernen", "Remove")}
          </Button>
        )}
      </div>
    </Field>
  );
}

export function MailSettingsCard() {
  const locale = useLocale();
  const L = (de: string, en: string) => bi(locale, de, en);
  const [s, setS] = useState<MailSettings | null>(null);
  const [secretsSet, setSecretsSet] = useState<Record<SecretKey, boolean>>({ smtpPassword: false, jmapToken: false, webhookToken: false });
  const [secrets, setSecrets] = useState<Partial<Record<SecretKey, string | null>>>({});
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    api<{ settings: MailSettings; secretsSet: Record<SecretKey, boolean> }>("/api/system/mail")
      .then((r) => (setS(r.settings), setSecretsSet(r.secretsSet)))
      .catch((e) => toast.error(e.message));
  }, []);
  if (!s) return <Spinner />;

  const set = (p: Partial<MailSettings>) => (setS({ ...s, ...p }), setDirty(true));
  const sub = <K extends "smtp" | "jmap" | "webhook">(k: K, p: Partial<MailSettings[K]>) => set({ [k]: { ...s[k], ...p } } as Partial<MailSettings>);
  const sec = (k: SecretKey, v: string | null) => (setSecrets({ ...secrets, [k]: v }), setDirty(true));

  const errorText = (e: unknown) => {
    if (e instanceof ApiError && e.details && typeof e.details === "object" && "issues" in e.details) {
      const i = (e.details as { issues: { path: string; message: string }[] }).issues[0];
      return `${i.path}: ${i.message}`;
    }
    return (e as Error).message;
  };
  const save = async () => {
    setBusy("save");
    try {
      const r = await api<{ settings: MailSettings; secretsSet: Record<SecretKey, boolean> }>("/api/system/mail", { method: "PUT", json: { settings: s, secrets } });
      setS(r.settings);
      setSecretsSet(r.secretsSet);
      setSecrets({});
      setDirty(false);
      toast.success(L("Gespeichert", "Saved"));
      return true;
    } catch (e) {
      toast.error(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const test = async () => {
    if (dirty && !(await save())) return;
    setBusy("test");
    try {
      await api("/api/system/mail/test", { method: "POST" });
      toast.success(L("Testnachricht gesendet – bitte Postfach prüfen.", "Test sent – please check your inbox."));
    } catch (e) {
      toast.error(`${L("Test fehlgeschlagen", "Test failed")}: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const needsMail = s.provider === "smtp" || s.provider === "jmap";
  return (
    <Section
      title={L("Benachrichtigung bei Kontaktanfragen", "Contact form notifications")}
      description={L(
        "Nachrichten werden immer im Posteingang gespeichert. Zusätzlich kannst du sie per E-Mail oder Webhook zugestellt bekommen. Antworten gehen direkt an den Absender (Reply-To).",
        "Messages are always stored in the inbox. Additionally you can receive them via e-mail or webhook. Replies go straight to the sender (Reply-To).",
      )}
    >
      <Segmented
        label="Provider"
        value={s.provider}
        onChange={(provider) => set({ provider })}
        options={[
          { value: "none", label: L("Aus", "Off") },
          { value: "smtp", label: "SMTP" },
          { value: "jmap", label: "JMAP" },
          { value: "webhook", label: "Webhook" },
        ]}
      />

      {needsMail && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={L("Empfänger (deine Adresse)", "Recipient (your address)")} htmlFor="m-to">
            <Input id="m-to" type="email" value={s.to} onChange={(e) => set({ to: e.target.value })} placeholder="ich@example.com" />
          </Field>
          <Field label={L("Absender-Adresse", "Sender address")} help={s.provider === "jmap" ? L("Muss eine Identität deines JMAP-Kontos sein.", "Must be an identity of your JMAP account.") : L("Muss vom Server erlaubt sein.", "Must be allowed by the server.")} htmlFor="m-from">
            <Input id="m-from" type="email" value={s.fromEmail} onChange={(e) => set({ fromEmail: e.target.value })} placeholder="homepage@example.com" />
          </Field>
          <Field label={L("Absender-Name", "Sender name")} htmlFor="m-fromname">
            <Input id="m-fromname" value={s.fromName} onChange={(e) => set({ fromName: e.target.value })} placeholder="Homepage" />
          </Field>
          <Field label={L("Betreff-Präfix", "Subject prefix")} htmlFor="m-prefix">
            <Input id="m-prefix" value={s.subjectPrefix} onChange={(e) => set({ subjectPrefix: e.target.value })} />
          </Field>
        </div>
      )}

      {s.provider === "smtp" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Server" htmlFor="m-host" className="sm:col-span-2">
            <Input id="m-host" value={s.smtp.host} onChange={(e) => sub("smtp", { host: e.target.value })} placeholder="smtp.example.com" />
          </Field>
          <Field label={L("Verschlüsselung", "Encryption")}>
            <Segmented
              label="Security"
              value={s.smtp.security}
              onChange={(security) => sub("smtp", { security, port: security === "tls" ? 465 : security === "starttls" ? 587 : 25 })}
              options={[
                { value: "starttls", label: "STARTTLS" },
                { value: "tls", label: "SSL/TLS" },
                { value: "none", label: L("Keine", "None") },
              ]}
            />
          </Field>
          <Field label="Port" htmlFor="m-port">
            <Input id="m-port" type="number" min={1} max={65535} value={s.smtp.port} onChange={(e) => sub("smtp", { port: Number(e.target.value) || 587 })} />
          </Field>
          <Field label={L("Benutzername", "Username")} htmlFor="m-user">
            <Input id="m-user" autoComplete="off" value={s.smtp.user} onChange={(e) => sub("smtp", { user: e.target.value })} />
          </Field>
          <SecretInput id="m-pass" label={L("Passwort", "Password")} isSet={secretsSet.smtpPassword} value={secrets.smtpPassword} onChange={(v) => sec("smtpPassword", v)} onClear={() => sec("smtpPassword", null)} locale={locale} />
          {s.smtp.security === "none" && <p className="text-xs text-amber-600 sm:col-span-2 dark:text-amber-400">{L("Ohne Verschlüsselung werden Zugangsdaten im Klartext übertragen – nur im lokalen Netz verwenden.", "Without encryption credentials travel in plain text – only use on a local network.")}</p>}
        </div>
      )}

      {s.provider === "jmap" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={L("Session-URL", "Session URL")} help={L("z. B. https://api.fastmail.com/jmap/session oder https://mail.example.com/.well-known/jmap", "e.g. https://api.fastmail.com/jmap/session or https://mail.example.com/.well-known/jmap")} htmlFor="m-jurl" className="sm:col-span-2">
            <Input id="m-jurl" type="url" value={s.jmap.sessionUrl} onChange={(e) => sub("jmap", { sessionUrl: e.target.value })} />
          </Field>
          <Field label={L("Anmeldung", "Authentication")}>
            <Segmented
              label="Auth"
              value={s.jmap.authType}
              onChange={(authType) => sub("jmap", { authType })}
              options={[
                { value: "bearer", label: "API-Token" },
                { value: "basic", label: L("Benutzer + Passwort", "User + password") },
              ]}
            />
          </Field>
          {s.jmap.authType === "basic" ? (
            <Field label={L("Benutzername", "Username")} htmlFor="m-juser">
              <Input id="m-juser" autoComplete="off" value={s.jmap.user} onChange={(e) => sub("jmap", { user: e.target.value })} />
            </Field>
          ) : (
            <div />
          )}
          <SecretInput id="m-jtok" label={s.jmap.authType === "basic" ? L("Passwort / App-Passwort", "Password / app password") : "API-Token"} isSet={secretsSet.jmapToken} value={secrets.jmapToken} onChange={(v) => sec("jmapToken", v)} onClear={() => sec("jmapToken", null)} locale={locale} />
          <Field label={L("Identität (optional)", "Identity (optional)")} help={L("Leer = Absender-Adresse bzw. erste Identität.", "Empty = sender address or first identity.")} htmlFor="m-jid">
            <Input id="m-jid" type="email" value={s.jmap.identityEmail} onChange={(e) => sub("jmap", { identityEmail: e.target.value })} />
          </Field>
        </div>
      )}

      {s.provider === "webhook" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="URL" htmlFor="m-wurl" className="sm:col-span-2" help={s.webhook.format === "ntfy" ? L("Topic-URL, z. B. https://ntfy.sh/mein-geheimes-topic", "Topic URL, e.g. https://ntfy.sh/my-secret-topic") : undefined}>
            <Input id="m-wurl" type="url" value={s.webhook.url} onChange={(e) => sub("webhook", { url: e.target.value })} placeholder="https://…" />
          </Field>
          <Field label={L("Format", "Format")} htmlFor="m-wfmt">
            <Select id="m-wfmt" value={s.webhook.format} onChange={(e) => sub("webhook", { format: e.target.value as MailSettings["webhook"]["format"] })}>
              <option value="json">{L("JSON (allgemein, n8n, Home Assistant …)", "JSON (generic, n8n, Home Assistant …)")}</option>
              <option value="ntfy">ntfy</option>
              <option value="discord">Discord</option>
              <option value="slack">Slack / Mattermost</option>
            </Select>
          </Field>
          <SecretInput id="m-wtok" label={L("Bearer-Token (optional)", "Bearer token (optional)")} isSet={secretsSet.webhookToken} value={secrets.webhookToken} onChange={(v) => sec("webhookToken", v)} onClear={() => sec("webhookToken", null)} locale={locale} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={save} disabled={!!busy || !dirty}>
          {busy === "save" ? <Spinner /> : <Check />} {L("Speichern", "Save")}
        </Button>
        {s.provider !== "none" && (
          <Button onClick={test} disabled={!!busy}>
            {busy === "test" ? <Spinner /> : <Send />} {L("Test senden", "Send test")}
          </Button>
        )}
        {Object.values(secretsSet).some(Boolean) && (
          <Badge>
            <KeyRound className="size-3" /> {L("Zugangsdaten verschlüsselt", "Credentials encrypted")}
          </Badge>
        )}
      </div>
    </Section>
  );
}
