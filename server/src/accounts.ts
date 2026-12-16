// accounts.ts: local (username + password) accounts for teachers, admins and filter admins.
//
// Accounts live in the `users` table. Its key column is called `email` for historical reasons: it is the account
// id, and for local accounts it is the same as `username` (an email address used only as a login name). An
// account can also have `google_email`, letting that Google account sign in to it (auth.ts).
// Used by routes.ts (login, admin account management, own password change), setup.ts (wizard) and index.ts
// (bootstrapLocalAdmin at startup). Password hashing is in password.ts.
//
// Debugging: "Too many wrong passwords" is a 5-minute lock after 5 wrong tries (failed_logins / locked_until
// columns); an admin's "Set password" clears it. A locked-out only admin can also be recovered by starting the
// server once with ADMIN_USERNAME/ADMIN_PASSWORD for a NEW username (bootstrapLocalAdmin never changes existing ones).

import { db, normEmail } from "./db.js";
import { getConfig } from "./config.js";
import { checkPassword, checkUsername, hashPassword, normUsername, verifyPassword } from "./password.js";

/** A problem the person using the program can fix (wrong input, locked account...). `status` is the HTTP code to send. */
export class AccountError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** After this many wrong passwords in a row the account is locked for LOCK_MS. A correct password resets the count. */
export const MAX_FAILED_LOGINS = 5;
export const LOCK_MS = 5 * 60 * 1000;

// A real hash that nothing matches. Checking a login for an unknown username against it keeps the response time
// the same as for a real account, so the login form can't be used to discover which usernames exist.
const DUMMY_HASH = await hashPassword("not-a-real-password-" + Math.random());

interface LoginRow {
  email: string;
  password_hash: string | null;
  failed_logins: number;
  locked_until: number;
}

/**
 * Checks a username and password. On success returns the account id (the `users.email` value) so the caller can
 * start a session. Throws AccountError for a wrong password or a locked account.
 */
export async function attemptLocalLogin(usernameInput: unknown, password: unknown, now = Date.now()): Promise<string> {
  const username = normUsername(usernameInput);
  const row = db
    .prepare("SELECT email, password_hash, failed_logins, locked_until FROM users WHERE username = ?")
    .get(username) as LoginRow | undefined;
  const pw = typeof password === "string" ? password.slice(0, 200) : "";

  if (!row || !row.password_hash) {
    await verifyPassword(pw, DUMMY_HASH);
    throw new AccountError("Wrong email or password.", 401);
  }
  if (row.locked_until > now) {
    const mins = Math.ceil((row.locked_until - now) / 60000);
    throw new AccountError(`Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`, 429);
  }
  if (await verifyPassword(pw, row.password_hash)) {
    db.prepare("UPDATE users SET failed_logins = 0, locked_until = 0 WHERE email = ?").run(row.email);
    return row.email;
  }
  const fails = row.failed_logins + 1;
  if (fails >= MAX_FAILED_LOGINS) {
    db.prepare("UPDATE users SET failed_logins = 0, locked_until = ? WHERE email = ?").run(now + LOCK_MS, row.email);
  } else {
    db.prepare("UPDATE users SET failed_logins = ? WHERE email = ?").run(fails, row.email);
  }
  throw new AccountError("Wrong email or password.", 401);
}

/** A role from a form: "admin", "filter" (filter admin), "counselor", or "teacher" for anything else. */
export function cleanRole(r: unknown): "teacher" | "admin" | "filter" | "counselor" {
  return r === "admin" || r === "filter" || r === "counselor" ? r : "teacher";
}

export interface NewLocalAccount {
  username: unknown;
  name?: unknown;
  password: unknown;
  role?: unknown;
  /** Make them choose their own password the first time they sign in. */
  mustChange?: unknown;
  /** Optional: also let this Google address sign in to the same account. */
  googleEmail?: unknown;
}

/**
 * Checks everything about a new account that can be checked without writing anything, and returns the cleaned-up
 * values. Throws AccountError describing the first problem. (Also used by the setup wizard to check every account
 * before creating any of them.)
 */
export function validateNewAccount(a: NewLocalAccount) {
  const username = normUsername(a.username);
  const badName = checkUsername(username);
  if (badName) throw new AccountError(badName);
  const badPw = checkPassword(a.password);
  if (badPw) throw new AccountError(badPw);
  const name = String(a.name ?? "").trim().slice(0, 100);
  if (!name) throw new AccountError("Enter the person's name so accounts can be traced to a real person.");
  const role = cleanRole(a.role);
  const google = a.googleEmail ? normEmail(String(a.googleEmail)) : null;
  if (google && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(google)) throw new AccountError("That Google email address is not valid.");

  if (db.prepare("SELECT 1 FROM users WHERE email = ? OR username = ?").get(username, username))
    throw new AccountError("There is already an account with that email. To give it a password, use \"Set password\" on that account.", 409);
  if (google && db.prepare("SELECT 1 FROM users WHERE google_email = ? OR email = ?").get(google, google))
    throw new AccountError("That Google address already belongs to another account.", 409);
  return { username, name, role, google };
}

/** Creates a username + password account. Throws AccountError if the input is not acceptable. */
export async function createLocalAccount(a: NewLocalAccount): Promise<string> {
  const { username, name, role, google } = validateNewAccount(a);
  const hash = await hashPassword(a.password as string);
  db.prepare(
    `INSERT INTO users (email, username, name, role, password_hash, must_change_password, google_email, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(username, username, name, role, hash, a.mustChange ? 1 : 0, google, Date.now());
  return username;
}

/**
 * Admin sets a new password for someone (the admin types it in for them). Also signs them out everywhere, clears any
 * lockout, and records whether they must pick their own password at next sign-in.
 */
export async function adminSetPassword(id: string, password: unknown, mustChange: boolean, newUsername?: unknown): Promise<void> {
  const bad = checkPassword(password);
  if (bad) throw new AccountError(bad);
  const row = db.prepare("SELECT username FROM users WHERE email = ?").get(id) as { username: string | null } | undefined;
  if (!row) throw new AccountError("No such account.", 404);

  // A Google-only account has no username yet. Its id is already an email address, so that becomes the login name.
  let username = row.username;
  if (!username) {
    username = normUsername(newUsername || (id.includes("@") ? id : ""));
    if (!username) throw new AccountError("Enter an email address to use as the login for this account.");
    const badName = checkUsername(username);
    if (badName) throw new AccountError(badName);
    if (db.prepare("SELECT 1 FROM users WHERE (username = ? OR email = ?) AND email != ?").get(username, username, id))
      throw new AccountError("That email is already used by another account.", 409);
  }
  const hash = await hashPassword(password as string);
  db.prepare(
    "UPDATE users SET username = ?, password_hash = ?, must_change_password = ?, failed_logins = 0, locked_until = 0 WHERE email = ?",
  ).run(username, hash, mustChange ? 1 : 0, id);
  db.prepare("DELETE FROM sessions WHERE email = ?").run(id);
}

/** A signed-in person changes their own password. Their other sessions are ended; `keepToken` stays signed in. */
export async function changeOwnPassword(id: string, current: unknown, next: unknown, keepToken: string | undefined): Promise<void> {
  const row = db.prepare("SELECT password_hash FROM users WHERE email = ?").get(id) as { password_hash: string | null } | undefined;
  if (!row?.password_hash) throw new AccountError("This account signs in with Google, so it has no password to change.");
  if (!(await verifyPassword(typeof current === "string" ? current : "", row.password_hash)))
    throw new AccountError("Your current password is not right.", 403);
  const bad = checkPassword(next);
  if (bad) throw new AccountError(bad);
  if (next === current) throw new AccountError("Choose a password different from the current one.");
  const hash = await hashPassword(next as string);
  db.prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE email = ?").run(hash, id);
  db.prepare("DELETE FROM sessions WHERE email = ? AND token != ?").run(id, keepToken ?? "");
}

/** Number of admin accounts (0 on a brand-new server, which is what makes the setup wizard appear). */
export const adminCount = () => (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n;

/**
 * Optional first-admin shortcut until the setup wizard exists: if ADMIN_USERNAME and ADMIN_PASSWORD are set and no
 * such account exists yet, create it. Never changes an existing account, so removing the variables afterwards is safe.
 */
export async function bootstrapLocalAdmin(): Promise<void> {
  const username = normUsername(getConfig("ADMIN_USERNAME"));
  const password = getConfig("ADMIN_PASSWORD");
  if (!username || !password) return;
  if (db.prepare("SELECT 1 FROM users WHERE username = ? OR email = ?").get(username, username)) return;
  await createLocalAccount({
    username,
    password,
    role: "admin",
    name: getConfig("ADMIN_NAME") || username.split("@")[0],
    mustChange: false,
  });
  console.log(`Created local admin account "${username}" from ADMIN_USERNAME/ADMIN_PASSWORD. You can remove those settings now.`);
}
