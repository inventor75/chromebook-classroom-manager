import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { OAuth2Client } from "google-auth-library";
import { db, normEmail, type User } from "./db.js";
import { getConfig } from "./config.js";

// Google sign-in is optional and can be connected later from the admin page, so these are read each time
// instead of once at startup. (An environment variable still overrides what is saved; see config.ts.)
export const googleClientId = () => getConfig("GOOGLE_CLIENT_ID");
export const allowedDomain = () => getConfig("ALLOWED_DOMAIN").toLowerCase();
/** Passwordless "type any email" login, for developing on your own machine only. Off unless DEV_LOGIN=true. */
export const devLoginEnabled = () => process.env.DEV_LOGIN === "true";
const adminEmails = () => getConfig("ADMIN_EMAILS").split(",").map(normEmail).filter(Boolean);
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const COOKIE = "sid";

let googleClient: { id: string; client: OAuth2Client } | null = null;
function google(): OAuth2Client | null {
  const id = googleClientId();
  if (!id) return null;
  if (googleClient?.id !== id) googleClient = { id, client: new OAuth2Client(id) };
  return googleClient.client;
}

/** Make sure the admins listed in ADMIN_EMAILS exist (as Google-sign-in accounts). */
export function bootstrapAdmins() {
  const up = db.prepare(
    `INSERT INTO users (email, google_email, role, created_at) VALUES (?, ?, 'admin', ?)
     ON CONFLICT(email) DO UPDATE SET role = 'admin', google_email = COALESCE(google_email, excluded.google_email)`,
  );
  for (const e of adminEmails()) up.run(e, e, Date.now());
}

/** Verify a Google ID token; returns the verified email or throws. */
export async function verifyGoogleCredential(credential: string): Promise<{ email: string; name?: string }> {
  const client = google();
  if (!client) throw new Error("Google login is not configured");
  const ticket = await client.verifyIdToken({ idToken: credential, audience: googleClientId() });
  const p = ticket.getPayload();
  if (!p?.email || !p.email_verified) throw new Error("unverified email");
  const email = normEmail(p.email);
  const domain = allowedDomain();
  if (domain && (p.hd?.toLowerCase() !== domain || !email.endsWith("@" + domain))) {
    throw new Error("wrong domain");
  }
  return { email, name: p.name };
}

/** The account id (`users.email`) that a verified Google address signs in to, or undefined if there is none. */
export function accountForGoogleEmail(email: string): string | undefined {
  const row = db.prepare("SELECT email FROM users WHERE google_email = ? OR email = ?").get(email, email) as
    | { email: string }
    | undefined;
  return row?.email;
}

export function createSession(email: string): string {
  const token = randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token, email, expires_at) VALUES (?, ?, ?)").run(
    token,
    email,
    Date.now() + SESSION_MS,
  );
  return token;
}

export function destroySession(token: string) {
  db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

export function userFromToken(token: string | undefined): User | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.email, u.name, u.role, u.must_change_password AS mc FROM sessions s JOIN users u ON u.email = s.email
       WHERE s.token = ? AND s.expires_at > ?`,
    )
    .get(token, Date.now()) as { email: string; name: string | null; role: User["role"]; mc: number } | undefined;
  return row ? { email: row.email, name: row.name, role: row.role, mustChange: row.mc === 1 } : null;
}

/**
 * Should the login cookie be marked Secure (only ever sent over https)? COOKIE_SECURE=true/false forces it; by
 * default it follows the request: yes when the browser reached us over https, either directly or through a proxy
 * such as Cloudflare Tunnel or Caddy (they say so in X-Forwarded-Proto). A plain-http visit, for example by local IP
 * during setup, still gets a cookie that works. (A client faking the header can only make its own cookie stricter.)
 */
export function cookieShouldBeSecure(req: FastifyRequest): boolean {
  const forced = getConfig("COOKIE_SECURE").trim().toLowerCase();
  if (forced === "true") return true;
  if (forced === "false") return false;
  const fwd = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  return fwd === "https" || req.protocol === "https";
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MS / 1000,
    secure: cookieShouldBeSecure(reply.request),
  });
}

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
  }
}

/**
 * Like requireUser, but also lets through someone who must still choose a new password. Only the few routes that
 * show who you are, change your password or sign you out use this; everything else uses requireUser.
 */
export async function requireUserEvenIfMustChange(req: FastifyRequest, reply: FastifyReply) {
  const user = userFromToken(req.cookies[COOKIE]);
  if (!user) return reply.code(401).send({ error: "not logged in" });
  req.user = user;
}

/** Any signed-in account (any role) with no pending "choose a new password" step. */
export async function requireSignedIn(req: FastifyRequest, reply: FastifyReply) {
  await requireUserEvenIfMustChange(req, reply);
  if (reply.sent) return;
  if (req.user!.mustChange) return reply.code(403).send({ error: "Choose a new password first.", code: "must_change_password" });
}

/**
 * A teacher or admin. Filter admins are turned away: their account only reaches the Filters page (see
 * requireFilterAdmin), never classes, screens or students' pages.
 */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  await requireSignedIn(req, reply);
  if (reply.sent) return;
  if (req.user!.role === "filter") return reply.code(403).send({ error: "Your account can only use the Filters page.", code: "filter_only" });
}

/** An admin or a filter admin: the Filters page and its API. */
export async function requireFilterAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireSignedIn(req, reply);
  if (reply.sent) return;
  if (req.user!.role !== "admin" && req.user!.role !== "filter") return reply.code(403).send({ error: "Only admins and filter admins can change the web filter." });
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (reply.sent) return;
  if (req.user!.role !== "admin") return reply.code(403).send({ error: "admin only" });
}
