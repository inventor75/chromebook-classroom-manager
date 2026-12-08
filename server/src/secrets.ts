// secrets.ts: the shared "student key" that lets a Chromebook connect to /ws/student.
// Used by index.ts (checks it on every connection, creates one on first start), routes.ts (Settings page shows and
// rotates it) and extension.ts (puts it in the Google Admin policy JSON the Settings page offers).
// Debugging: every Chromebook failing with close code 4401 right after a change usually means the key in the Google
// Admin extension policy no longer matches this one (for example STUDENT_KEY changed in .env, or someone rotated it).

import { randomBytes } from "node:crypto";
import { getConfig, setConfig } from "./config.js";

// The "student key" is the shared secret the Chromebook extension sends to prove it is ours. It is set in the
// Google Admin extension policy. If nobody configured one, the server makes a strong random one on first start.

/** The key students must present. Read each time, so rotating it takes effect immediately. */
export const studentKey = () => getConfig("STUDENT_KEY");

/** True when the key comes from the environment (.env / Docker) and so can't be changed from the web page. */
export const studentKeyLockedByEnvironment = () => !!process.env.STUDENT_KEY;

const makeKey = () => randomBytes(24).toString("hex"); // 48 hex characters: safe in a WebSocket header

/** Makes sure a key exists. Returns true if it just created one. */
export function ensureStudentKey(): boolean {
  if (studentKey()) return false;
  setConfig("STUDENT_KEY", makeKey());
  return true;
}

/** Replaces the key with a new random one and returns it. Every extension must then be given the new key. */
export function rotateStudentKey(): string {
  if (studentKeyLockedByEnvironment()) throw new Error("The student key is set by the server's environment and can't be rotated here.");
  const key = makeKey();
  setConfig("STUDENT_KEY", key);
  return key;
}
