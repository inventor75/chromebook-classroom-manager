import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { OAuth2Client } from "google-auth-library";
import { db, normEmail, type User } from "./db.js";
import { getConfig } from "./config.js";

export const GOOGLE_CLIENT_ID = getConfig("GOOGLE_CLIENT_ID");
export const ALLOWED_DOMAIN = getConfig("ALLOWED_DOMAIN").toLowerCase();
export const DEV_LOGIN = !GOOGLE_CLIENT_ID; // password-less login, local development only
const ADMIN_EMAILS = getConfig("ADMIN_EMAILS").split(",").map(normEmail).filter(Boolean);
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const COOKIE = "sid";

const google = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

/** Make sure configured admins exist in the users table. */
export function bootstrapAdmins() {
  const up = db.prepare(
    `INSERT INTO users (email, role, created_at) VALUES (?, 'admin', ?)
     ON CONFLICT(email) DO UPDATE SET role = 'admin'`,
  );
  for (const e of ADMIN_EMAILS) up.run(e, Date.now());
}

/** Verify a Google ID token; returns the verified email or throws. */
export async function verifyGoogleCredential(credential: string): Promise<{ email: string; name?: string }> {
  if (!google) throw new Error("Google login is not configured");
  const ticket = await google.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
  const p = ticket.getPayload();
  if (!p?.email || !p.email_verified) throw new Error("unverified email");
  const email = normEmail(p.email);
  if (ALLOWED_DOMAIN && (p.hd?.toLowerCase() !== ALLOWED_DOMAIN || !email.endsWith("@" + ALLOWED_DOMAIN))) {
    throw new Error("wrong domain");
  }
  return { email, name: p.name };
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
      `SELECT u.email, u.name, u.role FROM sessions s JOIN users u ON u.email = s.email
       WHERE s.token = ? AND s.expires_at > ?`,
    )
    .get(token, Date.now()) as User | undefined;
  return row ?? null;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MS / 1000,
    secure: getConfig("COOKIE_SECURE") === "true",
  });
}

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
  }
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const user = userFromToken(req.cookies[COOKIE]);
  if (!user) return reply.code(401).send({ error: "not logged in" });
  req.user = user;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (reply.sent) return;
  if (req.user!.role !== "admin") return reply.code(403).send({ error: "admin only" });
}
