import { handler, HttpError, json, requireAuth } from "@/lib/server/http";
import { notifyContact } from "@/lib/server/notify";
import { siteUrl } from "@/lib/server/site-url";

/** Sends a test notification with the saved settings and reports the exact error. */
export const POST = handler(async (req: Request) => {
  const s = await requireAuth(req, "system");
  try {
    const sent = await notifyContact({
      name: s.user.displayName || s.user.username,
      email: s.user.email,
      subject: "Testnachricht / Test message",
      message: "Diese Testnachricht bestätigt, dass Benachrichtigungen für dein Kontaktformular funktionieren.\nThis test confirms that contact form notifications work.",
      createdAt: Date.now(),
      adminUrl: `${await siteUrl()}/admin/messages`,
    });
    if (!sent) throw new HttpError(400, "No provider configured");
    return json({ ok: true });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, (e as Error).message.slice(0, 300));
  }
});
