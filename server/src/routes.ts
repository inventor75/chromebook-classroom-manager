import type { FastifyInstance } from "fastify";
import {
  ALLOWED_DOMAIN,
  COOKIE,
  DEV_LOGIN,
  GOOGLE_CLIENT_ID,
  createSession,
  destroySession,
  requireAdmin,
  requireUser,
  setSessionCookie,
  verifyGoogleCredential,
} from "./auth.js";
import { directoryConfigured, getSettings, getStatus, listOus, runSync, saveSettings } from "./directory.js";
import {
  classWithStudents,
  db,
  normEmail,
  parseEmails,
  setClassStudents,
  type ClassRow,
  type User,
} from "./db.js";

const clean = (s: unknown, max = 100) => String(s ?? "").trim().slice(0, max);

function canEdit(user: User, c: ClassRow) {
  return user.role === "admin" || c.owner_email === user.email;
}

export function registerRoutes(app: FastifyInstance, onRosterChange: () => void) {
  // ---- auth ----
  app.get("/api/config", async () => ({
    googleClientId: GOOGLE_CLIENT_ID,
    allowedDomain: ALLOWED_DOMAIN,
    devLogin: DEV_LOGIN,
  }));

  const login = (email: string, name: string | undefined, reply: any) => {
    const user = db.prepare("SELECT email, name, role FROM users WHERE email = ?").get(email) as User | undefined;
    if (!user) return reply.code(403).send({ error: "This account is not set up as a teacher. Ask an admin to add you." });
    if (name && !user.name) db.prepare("UPDATE users SET name = ? WHERE email = ?").run(name, email);
    setSessionCookie(reply, createSession(email));
    return { email: user.email, name: user.name ?? name ?? null, role: user.role };
  };

  app.post("/api/auth/google", async (req, reply) => {
    try {
      const { email, name } = await verifyGoogleCredential(clean((req.body as any)?.credential, 4096));
      return login(email, name, reply);
    } catch {
      return reply.code(401).send({ error: "Google sign-in failed" });
    }
  });

  app.post("/api/auth/dev", async (req, reply) => {
    if (!DEV_LOGIN) return reply.code(404).send({ error: "not found" });
    return login(normEmail(clean((req.body as any)?.email, 200)), undefined, reply);
  });

  app.post("/api/logout", async (req, reply) => {
    const t = req.cookies[COOKIE];
    if (t) destroySession(t);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/me", { preHandler: requireUser }, async (req) => req.user);

  // ---- classes ----
  app.get("/api/classes", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const rows = (
      u.role === "admin"
        ? db.prepare("SELECT id, name, period, owner_email FROM classes ORDER BY owner_email, period, name").all()
        : db
            .prepare("SELECT id, name, period, owner_email FROM classes WHERE owner_email = ? ORDER BY period, name")
            .all(u.email)
    ) as unknown as ClassRow[];
    return rows.map(classWithStudents);
  });

  app.post("/api/classes", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const b = (req.body ?? {}) as any;
    const name = clean(b.name);
    if (!name) return reply.code(400).send({ error: "name required" });
    let owner = u.email;
    if (u.role === "admin" && b.ownerEmail) owner = normEmail(clean(b.ownerEmail, 200));
    if (!db.prepare("SELECT 1 FROM users WHERE email = ?").get(owner))
      return reply.code(400).send({ error: "owner is not a teacher account" });
    const r = db
      .prepare("INSERT INTO classes (name, period, owner_email, created_at) VALUES (?, ?, ?, ?)")
      .run(name, clean(b.period, 20) || null, owner, Date.now());
    const id = Number(r.lastInsertRowid);
    if (b.students !== undefined) setClassStudents(id, parseEmails(b.students));
    onRosterChange();
    const row = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow;
    return classWithStudents(row);
  });

  app.patch("/api/classes/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const id = Number((req.params as any).id);
    const c = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow | undefined;
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const b = (req.body ?? {}) as any;
    const name = b.name !== undefined ? clean(b.name) : c.name;
    if (!name) return reply.code(400).send({ error: "name required" });
    const period = b.period !== undefined ? clean(b.period, 20) || null : c.period;
    let owner = c.owner_email;
    if (u.role === "admin" && b.ownerEmail) {
      owner = normEmail(clean(b.ownerEmail, 200));
      if (!db.prepare("SELECT 1 FROM users WHERE email = ?").get(owner))
        return reply.code(400).send({ error: "owner is not a teacher account" });
    }
    db.prepare("UPDATE classes SET name = ?, period = ?, owner_email = ? WHERE id = ?").run(name, period, owner, id);
    if (b.students !== undefined) setClassStudents(id, parseEmails(b.students));
    onRosterChange();
    return classWithStudents({ id, name, period, owner_email: owner });
  });

  app.delete("/api/classes/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const id = Number((req.params as any).id);
    const c = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow | undefined;
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    db.prepare("DELETE FROM classes WHERE id = ?").run(id);
    onRosterChange();
    return { ok: true };
  });

  // ---- directory (students pulled from Google Admin OUs) ----
  // Any signed-in teacher can search the synced students to build a class.
  app.get("/api/directory/students", { preHandler: requireUser }, async (req) => {
    const q = (req.query ?? {}) as any;
    const text = clean(q.q, 100).toLowerCase();
    const ou = clean(q.ou, 300);
    const like = `%${text.replace(/[%_\\]/g, "\\$&")}%`;
    const rows = db
      .prepare(
        `SELECT email, name, ou_path AS ou FROM directory_students
         WHERE active = 1 AND (? = '' OR ou_path = ?)
           AND (? = '' OR lower(email) LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\')
         ORDER BY name, email LIMIT 500`,
      )
      .all(ou, ou, text, like, like);
    return rows;
  });

  app.get("/api/directory/ous-in-use", { preHandler: requireUser }, async () =>
    db.prepare("SELECT ou_path AS ou, COUNT(*) AS n FROM directory_students WHERE active = 1 GROUP BY ou_path ORDER BY ou_path").all(),
  );

  // Admin: choose which OUs to import, and run the sync.
  app.get("/api/directory/settings", { preHandler: requireAdmin }, async () => ({
    configured: directoryConfigured(),
    settings: getSettings(),
    status: getStatus(),
  }));

  app.get("/api/directory/ous", { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return await listOus();
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  });

  app.put("/api/directory/settings", { preHandler: requireAdmin }, async (req) => {
    const b = (req.body ?? {}) as any;
    const paths = (v: unknown) =>
      Array.isArray(v) ? [...new Set(v.map((x) => clean(x, 300)).filter((x) => x.startsWith("/") && x.length > 1))] : [];
    saveSettings({ studentOus: paths(b.studentOus), teacherOus: paths(b.teacherOus) });
    return { settings: getSettings() };
  });

  app.post("/api/directory/sync", { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      const r = await runSync();
      onRosterChange();
      return r;
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  });

  // ---- admin: manage teachers ----
  app.get("/api/users", { preHandler: requireAdmin }, async () =>
    db.prepare("SELECT email, name, role FROM users ORDER BY role, email").all(),
  );

  app.post("/api/users", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const emails = parseEmails(b.emails ?? b.email);
    if (!emails.length) return reply.code(400).send({ error: "no valid emails" });
    const ins = db.prepare("INSERT OR IGNORE INTO users (email, role, created_at) VALUES (?, 'teacher', ?)");
    for (const e of emails) ins.run(e, Date.now());
    return { added: emails };
  });

  app.delete("/api/users/:email", { preHandler: requireAdmin }, async (req, reply) => {
    const email = normEmail(decodeURIComponent((req.params as any).email));
    if (email === req.user!.email) return reply.code(400).send({ error: "you can't remove yourself" });
    const owns = db.prepare("SELECT COUNT(*) AS n FROM classes WHERE owner_email = ?").get(email) as { n: number };
    if (owns.n > 0)
      return reply.code(409).send({ error: `They still own ${owns.n} class(es). Reassign or delete those first.` });
    db.prepare("DELETE FROM users WHERE email = ?").run(email);
    return { ok: true };
  });
}
