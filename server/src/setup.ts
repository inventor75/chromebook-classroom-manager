// setup.ts: the first-run setup wizard's server side.
// Used by index.ts (prints the setup code at startup while needsSetup() is true) and routes.ts (/api/setup/...
// endpoints the wizard page in public/app.js calls). Creates the first admin (and optional teachers) through
// accounts.ts, and saves the server address, school name and optional security choices.
// Debugging: lost the setup code? It is printed in the server log at startup (`docker compose logs classroom`);
// after 10 wrong tries the code stops working until the server restarts and prints a new one.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { AccountError, adminCount, createLocalAccount, validateNewAccount, type NewLocalAccount } from "./accounts.js";
import { getSetting, setConfig, setSetting } from "./config.js";
import { checkSecuritySettings, saveSecuritySettings } from "./security.js";
import { saveConcerningSettings } from "./concerning.js";

// First-run setup. A brand-new server has no accounts, so the first visitor could claim it. To stop a stranger
// who finds the address first from doing that, the wizard needs a one-time code that is only printed in the
// server's own log (which only the person running the server can read).

/** True until an admin exists and the wizard has been finished. Existing installs (that already have an admin) skip it. */
export const needsSetup = () => adminCount() === 0 && getSetting("setup.complete") !== "1";

let code: string | null = null;
let wrongAttempts = 0;
const MAX_WRONG_ATTEMPTS = 10; // after this the code stops working until the server restarts (and a new one is printed)

/** The current setup code, made on first use. Format: XXXX-XXXX. */
export function setupCode(): string {
  if (!code) {
    const hex = randomBytes(4).toString("hex").toUpperCase();
    code = `${hex.slice(0, 4)}-${hex.slice(4)}`;
  }
  return code;
}

function checkCode(given: unknown): void {
  if (wrongAttempts >= MAX_WRONG_ATTEMPTS)
    throw new AccountError("Too many wrong setup codes. Restart the server to get a new code.", 429);
  const a = Buffer.from(String(given ?? "").trim().toUpperCase());
  const b = Buffer.from(setupCode());
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    wrongAttempts++;
    throw new AccountError("That setup code is not right. Look in the server's log for it.", 403);
  }
}

/** Lets the wizard tell the person right away whether the code they typed is right (counts as an attempt if not). */
export function verifySetupCode(given: unknown): void {
  if (!needsSetup()) throw new AccountError("Setup has already been completed.", 409);
  checkCode(given);
}

/** The address teachers and Chromebooks use to reach this server. https is required, except for localhost testing. */
export function cleanPublicUrl(input: unknown): string {
  const raw = String(input ?? "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AccountError("The server address should look like https://classroom.yourschool.org");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:"))
    throw new AccountError("The server address must start with https:// (Chromebooks only install extensions from https).");
  if (u.pathname !== "/" || u.search || u.hash) throw new AccountError("Use just the address, with no path (for example https://classroom.yourschool.org).");
  return u.origin;
}

export interface SetupInput {
  code: unknown;
  admin: Omit<NewLocalAccount, "role" | "mustChange">;
  publicUrl?: unknown;
  schoolName?: unknown;
  teachers?: NewLocalAccount[];
  /** Optional choices from the wizard's security step: verified sign-in, device keys, concerning-content checks. */
  security?: { verifyMode?: unknown; verifyClientId?: unknown; deviceKeys?: unknown; concerning?: unknown };
}

/**
 * Finishes first-run setup: checks the code, validates everything up front (so a typo in the 3rd teacher doesn't
 * leave a half-set-up server), creates the admin and teachers, saves the settings and locks the wizard.
 * Returns the new admin's account id.
 */
export async function completeSetup(input: SetupInput): Promise<string> {
  if (!needsSetup()) throw new AccountError("Setup has already been completed.", 409);
  checkCode(input.code);

  const url = cleanPublicUrl(input.publicUrl);
  const school = String(input.schoolName ?? "").trim().slice(0, 100);
  const admin: NewLocalAccount = { ...input.admin, role: "admin", mustChange: false };
  const teachers = (input.teachers ?? []).slice(0, 200).map((t) => ({ ...t, role: "teacher" as const }));

  // Validate everything first, including duplicates between the rows themselves.
  const seen = new Set<string>();
  for (const [i, acct] of [admin, ...teachers].entries()) {
    try {
      const v = validateNewAccount(acct);
      if (seen.has(v.username)) throw new AccountError(`${v.username} is listed twice.`);
      seen.add(v.username);
    } catch (e) {
      if (e instanceof AccountError) throw new AccountError(i === 0 ? `Admin: ${e.message}` : `Teacher ${i}: ${e.message}`, e.status);
      throw e;
    }
  }

  // Optional security choices are checked now too, so a typo can't leave a half-set-up server.
  const sec = input.security ?? {};
  const secProblem = checkSecuritySettings({ verifyMode: sec.verifyMode ?? "off", verifyClientId: sec.verifyClientId ?? "" });
  if (secProblem) throw new AccountError(`Security: ${secProblem}`, 400);

  const id = await createLocalAccount(admin);
  for (const t of teachers) await createLocalAccount(t);
  if (url) setConfig("PUBLIC_URL", url);
  if (school) setConfig("SCHOOL_NAME", school);
  if (sec.verifyMode === "warn" || sec.verifyMode === "required") saveSecuritySettings({ verifyMode: sec.verifyMode, verifyClientId: sec.verifyClientId });
  if (sec.deviceKeys === true) saveSecuritySettings({ deviceKeys: true });
  if (sec.concerning === true) saveConcerningSettings({ enabled: true });
  setSetting("setup.complete", "1");
  code = null;
  return id;
}
