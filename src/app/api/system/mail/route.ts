import { z } from "zod";
import { handler, HttpError, json, readJson, requireAuth } from "@/lib/server/http";
import { getMailSettings, mailSettingsSchema, updateMailSettings } from "@/lib/server/notify";

const secret = z.union([z.string().max(2000), z.null()]).optional();
const body = z.object({
  settings: mailSettingsSchema,
  secrets: z.object({ smtpPassword: secret, jmapToken: secret, webhookToken: secret }).default({}),
});

/** Notification settings for the contact form. Secret values are write-only. */
export const GET = handler(async (req: Request) => {
  await requireAuth(req, "system");
  return json(await getMailSettings());
});

export const PUT = handler(async (req: Request) => {
  await requireAuth(req, "system");
  const input = body.parse(await readJson(req, 20_000));
  try {
    return json(await updateMailSettings(input.settings, input.secrets));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
