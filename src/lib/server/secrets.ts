import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, IS_LOCAL_DB } from "./db";

/**
 * Encryption for stored credentials (SMTP passwords, API tokens): AES-256-GCM.
 * Key source, in order:
 *   1. SECRET_KEY environment variable (required on Vercel / serverless)
 *   2. a random key file in the data directory (created on first use, mode 0600)
 * The key never lives in the database, so a leaked database dump alone reveals no secrets.
 */
let cached: Buffer | null = null;

function key(): Buffer {
  if (cached) return cached;
  if (process.env.SECRET_KEY) return (cached = createHash("sha256").update(process.env.SECRET_KEY).digest());
  if (!IS_LOCAL_DB || process.env.VERCEL) throw new Error("SECRET_KEY must be set to store credentials (serverless deployment).");
  const file = path.join(DATA_DIR, "secret.key");
  try {
    cached = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64");
  } catch {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    cached = randomBytes(32);
    fs.writeFileSync(file, cached.toString("base64"), { mode: 0o600 });
  }
  if (cached.length !== 32) throw new Error("Invalid secret.key");
  return cached;
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}

export function decryptSecret(stored: string): string {
  const [v, iv, tag, data] = stored.split(".");
  if (v !== "v1" || !iv || !tag || data === undefined) throw new Error("Invalid secret format");
  const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}
