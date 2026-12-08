// password.ts: password hashing and the rules for usernames and passwords of local accounts.
// Used by accounts.ts (create, sign in, change/reset password). No database access here, so it is easy to test
// (password.test.ts). Accounts that sign in with Google don't use any of this.

import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

// scrypt is a deliberately slow, memory-hungry password hash that ships with Node, so there is no extra
// dependency. The parameters are stored inside every hash, so they can be raised later without locking anyone out.
const N = 16384; // CPU/memory cost (2^14)
const R = 8;
const P = 1;
const KEY_LEN = 64;

const scrypt = (password: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(password, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );

/** Returns a self-describing hash like `scrypt$16384$8$1$<salt>$<hash>` (base64 parts). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** True only if `password` matches `stored`. Never throws on a malformed hash; it just returns false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![n, r, p].every(Number.isInteger)) return false;
  try {
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    const actual = await scrypt(password, salt, expected.length, { N: n, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export const MIN_PASSWORD = 8;

/** Returns a message describing what is wrong with the password, or null if it is acceptable. */
export function checkPassword(password: unknown): string | null {
  if (typeof password !== "string") return "Password is required.";
  if (password.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (password.length > 200) return "Password is too long.";
  return null;
}

/**
 * A person signs in with their email address. It is only used as a name to type in: it is not verified and no
 * email is ever sent to it. Stored lower-case with no surrounding spaces.
 */
export const normUsername = (s: unknown) => String(s ?? "").trim().toLowerCase();
export function checkUsername(username: string): string | null {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(username) && username.length <= 200 ? null : "Enter a valid email address.";
}
