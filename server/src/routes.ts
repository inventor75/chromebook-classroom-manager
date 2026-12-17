// =====================================================================================================================
// routes.ts: the HTTP API behind the dashboard (everything except the Filters page, which is filter-routes.ts)
// =====================================================================================================================
//
// Called once from index.ts: registerRoutes(app, onRosterChange, liveHooks). All routes are JSON under /api/ and are
// called by server/public/app.js (search there for the path, e.g. `"/api/classes"`). The static dashboard files
// themselves (index.html, app.js...) are served by @fastify/static in index.ts.
//
// Route map (in file order). Guard in [brackets]; see auth.ts for what each guard allows.
//   Sign-in        GET /api/config [public], POST /api/auth/login|google|dev [public], POST /api/logout,
//                  GET /api/me, POST /api/account/password [even if must change]
//   Setup wizard   GET /api/setup/status, POST /api/setup/code, POST /api/setup [public, need the setup code]
//   Classes        GET|POST /api/classes, PATCH|DELETE /api/classes/:id, GET /api/classes/:id/restricted [user]
//                  PUT /api/classes/:id/groups [user, class owner or admin]       (groups inside a class, groups.ts)
//   Class modes    GET|POST /api/rule-sets, PUT|DELETE /api/rule-sets/:id [user]   (saved modes, rulesets.ts)
//                  POST /api/rule-sets/:id/send, GET /api/rule-sets/:id/link, GET /api/mode-recipients,
//                  GET|POST /api/mode-links/:token [user]   (teachers sending each other a copy of a mode)
//   Join codes     POST /api/classes/:id/join-code, DELETE .../join-code/:kind, DELETE .../devices/:deviceId,
//                  PATCH /api/devices/:deviceId [user]                            (devices.ts)
//   Students       GET /api/students, /api/students/groups [user]                 (students.ts)
//   Directory      GET /api/directory/students|ous-in-use [user]; settings, key, admin-email, ous, sync [admin]
//   Accounts       GET|POST /api/users, POST /api/users/local, POST /api/users/:email/password,
//                  PATCH|DELETE /api/users/:email [admin]
//   Settings       /api/settings/server|extension|chromebooks|security|device-keys|screen|chat-log|concerning|
//                  backups|student-key|google [admin]; GET /api/extension-config [public, asked by the extension]
//   Records        GET /api/chat-log, /api/chat-archive/:name, /api/concerning [admin]; GET /api/activity [user]
//   Prompts        GET/PUT /api/settings/prompts [admin] (prompts.ts, AI chatbot prompts, off by default)
//   Alerts         GET /api/alerts, /api/alerts/count, POST /api/alerts/:kind/:id [admin, counselor] (counselor.ts)
//   History        GET /api/records/prompts|searches|sites, /api/records/:kind/export [admin only]
//                  (records.ts: the kept AI chatbot and search history, searchable, CSV export)
//   Student lookup GET /api/records/find?q=, /api/records/student?email=, /api/records/student/export [admin, counselor]
//                  (records.ts: one student at a time, searches and AI chats together; each opened student is logged)
//   Alert emails   GET/PUT /api/settings/email, POST /api/settings/email/test [admin];
//                  GET/PUT /api/alerts/email, POST /api/alerts/email/test [admin, counselor] (alert-email.ts)
//   Screenshots    GET /api/screenshots, GET .../:id/image, DELETE .../:id, PUT /api/settings/screenshots [admin];
//                  PUT /api/screenshots/:id/note [user, own screenshots only]
//
// Conventions:
//   - Errors are { error: "message for the person" } with a 4xx code; the dashboard shows the message as-is.
//   - Anything that changes class membership calls onRosterChange() so live connections update (index.ts).
//   - Anything an admin or teacher changes is written to the activity log with logActivity (activity.ts).
//   - Teachers get 404 (not 403) for classes that aren't theirs, so the API doesn't reveal which ids exist.
//   - Settings that are also environment variables refuse changes with 409 while the variable is set (config.ts).
//
// Debugging: Fastify logs each request with its status code. To try a route by hand, sign in in a browser and copy
// the "sid" cookie: curl -H "Cookie: sid=<token>" http://localhost:3000/api/me
// =====================================================================================================================

import { clearLogo, getLogo, logoVersion, setLogo } from "./branding.js";
import { classGroups, cleanGroups, setClassGroups } from "./groups.js";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { backupPath, backupsEnabled, listBackups, pruneBackups, runBackup } from "./backup.js";
import { backupDir } from "./paths.js";
import {
  COOKIE,
  accountForGoogleEmail,
  allowedDomain,
  createSession,
  destroySession,
  devLoginEnabled,
  googleClientId,
  requireAdmin,
  requireCounselor,
  requireUser,
  requireUserEvenIfMustChange,
  setSessionCookie,
  verifyGoogleCredential,
} from "./auth.js";
import { AccountError, adminCount, cleanRole, adminSetPassword, attemptLocalLogin, changeOwnPassword, createLocalAccount } from "./accounts.js";
import { getConfig, getSetting, setConfig, setSetting } from "./config.js";
import { listGroups, searchStudents } from "./students.js";
import { restrictedAmong } from "./filtering.js";
import { cleanPublicUrl, completeSetup, needsSetup, verifySetupCode } from "./setup.js";
import { rotateStudentKey, studentKey, studentKeyLockedByEnvironment } from "./secrets.js";
import { extensionInfo, policyFor } from "./extension.js";
import { SERVER_PROTOCOL } from "./protocol.js";
import {
  canChangeRuleSet, canSeeRuleSet, cleanOptions, copyRuleSetTo, deleteRuleSet, findModeRecipient, getRuleSet, listRuleSets,
  modeLinkToken, modeRecipients, normSites, ruleSetFromLinkToken, saveRuleSet,
} from "./rulesets.js";
import { checkSecuritySettings, deviceIdOfKey, forgetDeviceKey, listDeviceKeys, revokeDeviceKey, saveSecuritySettings, securitySettings } from "./security.js";
import { chatLogDays, listChatLog, saveChatLogDays } from "./chat.js";
import { archiveInfo, archivePath } from "./archive.js";
import { deleteScreenshot, getScreenshot, listScreenshots, saveScreenshotDays, screenshotDays, screenshotFile, setScreenshotNote } from "./screenshots.js";
import { SCREEN_PRESETS, saveScreenSettings, screenSettings } from "./screen.js";
import { aiSettingsForPage, listBatches, listLocalModels, localAiUrl, runAiCheck, saveAiSettings, tryAiCheck } from "./ai-check.js";
import { listBlockedAlerts, listConcernAlerts, openConcernCount, setHandled } from "./counselor.js";
import { prefsForPage, saveSender, savePrefs, senderForPage, sendTest, addressOf } from "./alert-email.js";
import { promptSettingsForPage, savePromptSettings } from "./prompts.js";
import { exportCsv, exportDetail, exportStudentCsv, findStudents, studentTimeline, listPrompts, listSearchRecords, recordSites, type RecordQuery } from "./records.js";
import { SourceError, addSource, concerningSettings, deleteSource, listConcerning, listSources, refreshSource, saveConcerningSettings, sourceWords } from "./concerning.js";
import { activityKeepDays, listActivity, logActivity } from "./activity.js";
import {
  directoryAdminEmail,
  directoryConfigured,
  getSettings,
  getStatus,
  keyLockedByEnvironment,
  keySummary,
  listOus,
  removeServiceAccountKey,
  runSync,
  saveServiceAccountKey,
  saveSettings,
} from "./directory.js";
import {
  classWithStudents,
  db,
  normEmail,
  parseEmails,
  setClassStudents,
  type ClassRow,
  type User,
  watchableStudents,
} from "./db.js";

import {
  activeJoinCodes,
  canManageDevice,
  classDevices,
  createJoinCode,
  getDevice,
  removeDeviceFromClass,
  renameDevice,
  stopJoinCode,
  type JoinKind,
} from "./devices.js";

/** Untrusted input -> trimmed string of at most `max` characters (undefined/null become ""). */
const clean = (s: unknown, max = 100) => String(s ?? "").trim().slice(0, max);

/** A class as the dashboard sees it: students, Chromebooks tied to it, and join codes that still work. */
const withMembers = (c: ClassRow) => ({
  ...classWithStudents(c), devices: classDevices(c.id), codes: activeJoinCodes(c.id), groups: classGroups(c.id),
  copiedFrom: (db.prepare("SELECT copied_from FROM classes WHERE id = ?").get(c.id) as { copied_from: string | null } | undefined)?.copied_from ?? null,
});
const loadClass = (id: number) =>
  db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow | undefined;

/** Only the class's owner or an admin may change a class (and its codes and Chromebooks). */
function canEdit(user: User, c: ClassRow) {
  return user.role === "admin" || c.owner_email === user.email;
}

/** Things only the main server file knows (who is connected right now); routes call these. */
export interface LiveHooks {
  onStudentKeyChange: () => void;
  connectedVersions: () => { version: string; count: number }[];
  studentHealth: () => unknown;
  requestUpdateChecks: () => { asked: number; old: number; needs: string };
  dropDevice: (deviceId: string, code: number, reason: string) => void;
  concerningChanged: () => void;
  promptsChanged: () => void;
  screenChanged: () => void;
}

export function registerRoutes(app: FastifyInstance, onRosterChange: () => void, live: LiveHooks) {
  // ---- auth ----
  // What the login page needs to know: which sign-in methods to offer. Public on purpose (no secrets in it).
  app.get("/api/config", async () => ({
    localLogin: true,
    googleClientId: googleClientId(),
    allowedDomain: allowedDomain(),
    devLogin: devLoginEnabled(),
    // Shown on the sign-in card (all optional): school name, an admin-written notice, the school's default look.
    schoolName: getConfig("SCHOOL_NAME"),
    signinNotice: getSetting("ui.signinNotice") ?? "",
    defaultLook: getSetting("ui.defaultLook") ?? "light",
    logoVersion: logoVersion(), // 0 = no school logo: show the plain red box
  }));

  // The school's logo (branding.ts). Public: the sign-in page and the Chromebooks' block pages show it. Other sites
  // may load it as a picture (the block page is a chrome-extension:// page), nothing else.
  app.get("/school-logo", async (_req, reply) => {
    const logo = getLogo();
    if (!logo) return reply.code(404).send({ error: "no school logo" });
    reply.header("Content-Type", logo.type);
    reply.header("Cache-Control", "public, max-age=300");
    reply.header("Cross-Origin-Resource-Policy", "cross-origin");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return reply.send(logo.data);
  });

  // Starts a session for an existing account id and returns who they are.
  const startSession = (id: string, googleName: string | undefined, reply: any) => {
    const user = db.prepare("SELECT email, name, role, must_change_password AS mc FROM users WHERE email = ?").get(id) as
      | { email: string; name: string | null; role: User["role"]; mc: number }
      | undefined;
    if (!user) return reply.code(403).send({ error: "This account is not set up as a teacher. Ask an admin to add you." });
    if (googleName && !user.name) db.prepare("UPDATE users SET name = ? WHERE email = ?").run(googleName, id);
    setSessionCookie(reply, createSession(id));
    return { email: user.email, name: user.name ?? googleName ?? null, role: user.role, mustChange: user.mc === 1 };
  };

  // Turns an AccountError into a clean HTTP reply; anything else is a real bug and is rethrown.
  const accountFailure = (e: unknown, reply: any) => {
    if (e instanceof AccountError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };

  // Username + password sign-in (accounts.ts checks the password and the lockout).
  app.post("/api/auth/login", async (req, reply) => {
    const b = (req.body ?? {}) as any;
    try {
      return startSession(await attemptLocalLogin(b.username, b.password), undefined, reply);
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // Google sign-in: the page gets a credential from Google's button (accounts.google.com/gsi) and posts it here.
  app.post("/api/auth/google", async (req, reply) => {
    let verified: { email: string; name?: string };
    try {
      verified = await verifyGoogleCredential(clean((req.body as any)?.credential, 4096));
    } catch {
      return reply.code(401).send({ error: "Google sign-in failed" });
    }
    const id = accountForGoogleEmail(verified.email);
    if (!id) return reply.code(403).send({ error: "This account is not set up as a teacher. Ask an admin to add you." });
    return startSession(id, verified.name, reply);
  });

  // Development only (DEV_LOGIN=true): sign in as any existing account without a password. 404 otherwise.
  app.post("/api/auth/dev", async (req, reply) => {
    if (!devLoginEnabled()) return reply.code(404).send({ error: "not found" });
    return startSession(normEmail(clean((req.body as any)?.email, 200)), undefined, reply);
  });

  // ---- first-run setup wizard ----
  // Public (nobody has an account yet), but needs the one-time code from the server log, and stops working for good
  // once an admin exists.
  app.get("/api/setup/status", async () => ({ needsSetup: needsSetup() }));

  // Step 1 of the wizard: check the code on its own so a typo is caught immediately, not at the very end.
  app.post("/api/setup/code", async (req, reply) => {
    try {
      verifySetupCode((req.body as any)?.code);
      return { ok: true };
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // Last step of the wizard: everything at once (see completeSetup in setup.ts).
  app.post("/api/setup", async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const acct = (x: any) => ({ username: x?.email, name: x?.name, password: x?.password, mustChange: x?.mustChange === true });
    try {
      const id = await completeSetup({
        code: b.code,
        admin: acct(b.admin),
        publicUrl: b.publicUrl,
        schoolName: b.schoolName,
        teachers: Array.isArray(b.teachers) ? b.teachers.map(acct) : [],
        security: b.security && typeof b.security === "object" ? b.security : undefined,
      });
      return startSession(id, undefined, reply); // sign the new admin straight in
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // The signed-in person changes their own password (also how a forced change is completed).
  app.post("/api/account/password", { preHandler: requireUserEvenIfMustChange }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    try {
      await changeOwnPassword(req.user!.email, b.current, b.next, req.cookies[COOKIE]);
      return { ok: true };
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  app.post("/api/logout", async (req, reply) => {
    const t = req.cookies[COOKIE];
    if (t) destroySession(t);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  // Who is signed in. The dashboard calls this first: 401 shows the sign-in card, mustChange shows "choose a password".
  app.get("/api/me", { preHandler: requireUserEvenIfMustChange }, async (req) => req.user);

  // ---- classes ----
  // Teachers see and change only their own classes; admins see all and may set another teacher as owner.
  app.get("/api/classes", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const rows = (
      u.role === "admin"
        ? db.prepare("SELECT id, name, period, owner_email FROM classes ORDER BY owner_email, period, name").all()
        : db
            .prepare("SELECT id, name, period, owner_email FROM classes WHERE owner_email = ? ORDER BY period, name")
            .all(u.email)
    ) as unknown as ClassRow[];
    return rows.map(withMembers);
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
    logActivity({ actor: u.email, action: "class-create", classId: id, target: owner !== u.email ? `owner ${owner}` : "" });
    const row = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow;
    return withMembers(row);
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
    const before = new Set(classWithStudents(c).students);
    db.prepare("UPDATE classes SET name = ?, period = ?, owner_email = ? WHERE id = ?").run(name, period, owner, id);
    const changes: string[] = [];
    if (name !== c.name) changes.push(`renamed from "${c.name}"`);
    if (owner !== c.owner_email) changes.push(`owner ${c.owner_email} → ${owner}`);
    if (b.students !== undefined) {
      // With studentsBefore (what the teacher's page showed), only the teacher's own additions and removals are
      // applied, so a student who joined with a code while the page was open isn't dropped by Save.
      let after = parseEmails(b.students);
      if (b.studentsBefore !== undefined) {
        const shown = new Set(parseEmails(b.studentsBefore));
        const wanted = new Set(after);
        after = [...new Set([...[...before].filter((e) => wanted.has(e) || !shown.has(e)), ...after])];
      }
      setClassStudents(id, after);
      const added = after.filter((e) => !before.has(e)).length;
      const removed = [...before].filter((e) => !after.includes(e)).length;
      if (added || removed) changes.push(`students +${added} −${removed}`);
    }
    onRosterChange();
    if (changes.length) logActivity({ actor: u.email, action: "class-edit", classId: id, detail: changes.join("; ") });
    return withMembers({ id, name, period, owner_email: owner });
  });

  app.delete("/api/classes/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const id = Number((req.params as any).id);
    const c = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow | undefined;
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    logActivity({ actor: u.email, action: "class-delete", classId: id, detail: `owner ${c.owner_email}` });
    db.prepare("DELETE FROM classes WHERE id = ?").run(id);
    onRosterChange();
    return { ok: true };
  });

  // ---- groups inside a class (groups.ts) ----
  // The live view's Groups box saves the whole list at once. Answers with the class, like PATCH.
  app.put("/api/classes/:id/groups", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const id = Number((req.params as any).id);
    const c = loadClass(id);
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const r = cleanGroups((req.body as any)?.groups);
    if ("error" in r) return reply.code(400).send({ error: r.error });
    const before = classGroups(id);
    setClassGroups(id, r.groups);
    const names = (l: { name: string; students: string[] }[]) => l.map((g) => `${g.name} (${g.students.length})`).join(", ");
    if (names(before) !== names(r.groups))
      logActivity({ actor: u.email, action: "class-groups", classId: id, detail: names(r.groups) || "no groups" });
    return withMembers(c);
  });

  // ---- sending a copy of a class to a substitute ----
  // Same idea as sending a mode: the copy (name, period, students and the room's Chromebooks) appears at once in the
  // other teacher's classes, marked with who sent it. It's a separate class: the sub deletes it when they're done,
  // and the original teacher's class is untouched. Join codes are not copied.
  app.post("/api/classes/:id/send", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const id = Number((req.params as any).id);
    const c = db.prepare("SELECT id, name, period, owner_email FROM classes WHERE id = ?").get(id) as unknown as ClassRow | undefined;
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const to = findModeRecipient((req.body as any)?.to);
    if (!to) return reply.code(400).send({ error: "No teacher with that email. Check the spelling, or ask an admin to add their account." });
    if (to.email === c.owner_email) return reply.code(400).send({ error: "That teacher already has this class." });
    const from = (db.prepare("SELECT name FROM users WHERE email = ?").get(c.owner_email) as { name: string | null } | undefined)?.name || c.owner_email;
    const taken = new Set((db.prepare("SELECT name FROM classes WHERE owner_email = ?").all(to.email) as { name: string }[]).map((r) => r.name.toLowerCase()));
    let name = c.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${c.name.slice(0, 50)} (${n})`;
    let newId = 0;
    db.exec("BEGIN");
    try {
      const r = db.prepare("INSERT INTO classes (name, period, owner_email, created_at, copied_from) VALUES (?, ?, ?, ?, ?)")
        .run(name, c.period, to.email, Date.now(), from);
      newId = Number(r.lastInsertRowid);
      db.prepare("INSERT INTO class_students (class_id, student_email) SELECT ?, student_email FROM class_students WHERE class_id = ?").run(newId, id);
      db.prepare("INSERT INTO class_devices (class_id, device_id, added_at) SELECT ?, device_id, ? FROM class_devices WHERE class_id = ?").run(newId, Date.now(), id);
      db.prepare("INSERT INTO class_groups (class_id, position, name, color, students) SELECT ?, position, name, color, students FROM class_groups WHERE class_id = ?").run(newId, id);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    onRosterChange();
    logActivity({ actor: u.email, action: "class-share", classId: newId, target: to.email, detail: `copy of class #${id} "${c.name}"` });
    return { ok: true, to: to.name || to.email, name, id: newId };
  });

  // ---- saved website rule sets ("Testing", "Research", ...) ----
  // These are saved class modes a teacher can start with one click; starting one happens over the WebSocket
  // ({type:"rules"} in index.ts), not here. Admins can share one with every teacher (owner = null).
  /** Validates a rule-set body; returns an error message string, or the cleaned values. */
  const ruleBody = (b: any) => {
    const name = String(b?.name ?? "").trim().slice(0, 60);
    const mode = b?.mode === "allow" || b?.mode === "block" || b?.mode === "open" ? b.mode : null;
    const options = cleanOptions(b?.options);
    const sites = mode === "open" ? [] : normSites(b?.sites);
    if (!name) return "give the rule set a name";
    if (!mode) return "choose a mode";
    if (mode !== "open" && !sites.length) return "add at least one website";
    if (mode === "open" && !options.oneTab && !options.mute && !options.noCopyPaste) return "choose at least one option, or a site list";
    return { name, mode, sites, options };
  };
  // Which students in this class are under a stricter web filter (no group names or reasons), so the teacher knows
  // they may need to open a site for them with a class mode.
  app.get("/api/classes/:id/restricted", { preHandler: requireUser }, async (req, reply) => {
    const emails = watchableStudents(req.user!, Number((req.params as any).id));
    if (!emails) return reply.code(404).send({ error: "No such class." });
    return restrictedAmong(emails);
  });

  app.get("/api/rule-sets", { preHandler: requireUser }, async (req) => listRuleSets(req.user!.email));
  app.post("/api/rule-sets", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const b = ruleBody(req.body);
    if (typeof b === "string") return reply.code(400).send({ error: b });
    const shared = u.role === "admin" && (req.body as any)?.shared === true;
    const id = saveRuleSet(null, shared ? null : u.email, b.name, b.mode, b.sites, b.options);
    logActivity({ actor: u.email, action: "ruleset-save", target: b.name, detail: shared ? "shared" : "" });
    return getRuleSet(id);
  });
  app.put("/api/rule-sets/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const cur = getRuleSet(Number((req.params as any).id));
    if (!cur || !canChangeRuleSet(cur, u)) return reply.code(404).send({ error: "rule set not found" });
    const b = ruleBody(req.body);
    if (typeof b === "string") return reply.code(400).send({ error: b });
    // An admin can share a mode with every teacher, or take a shared one back (it then belongs to that admin).
    const want = (req.body as any)?.shared;
    const owner = u.role === "admin" && typeof want === "boolean" ? (want ? null : cur.owner ?? u.email) : cur.owner;
    saveRuleSet(cur.id, owner, b.name, b.mode, b.sites, b.options);
    logActivity({ actor: u.email, action: "ruleset-save", target: b.name, detail: owner === null ? "shared" : "" });
    return getRuleSet(cur.id);
  });
  app.delete("/api/rule-sets/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const cur = getRuleSet(Number((req.params as any).id));
    if (!cur || !canChangeRuleSet(cur, u)) return reply.code(404).send({ error: "rule set not found" });
    deleteRuleSet(cur.id);
    logActivity({ actor: u.email, action: "ruleset-delete", target: cur.name });
    return { ok: true };
  });

  // ---- teachers sending each other a copy of a mode (rulesets.ts copyRuleSetTo) ----
  // No opt-in: the copy simply appears in the other teacher's own modes. Each send is in the activity log.
  const visibleSet = (req: any) => {
    const s = getRuleSet(Number(req.params.id));
    return s && canSeeRuleSet(s, req.user!) ? s : null;
  };
  // Who a mode can be sent to (suggestions for the "send to" box).
  app.get("/api/mode-recipients", { preHandler: requireUser }, async (req) => modeRecipients(req.user!.email));
  app.post("/api/rule-sets/:id/send", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const s = visibleSet(req);
    if (!s) return reply.code(404).send({ error: "That mode doesn't exist any more." });
    const to = findModeRecipient((req.body as any)?.to);
    if (!to) return reply.code(400).send({ error: "No teacher with that email. Check the spelling, or ask an admin to add their account." });
    if (to.email === u.email) return reply.code(400).send({ error: "That's you. Use “Make my own copy” to copy a mode for yourself." });
    const copy = copyRuleSetTo(s, to.email);
    logActivity({ actor: u.email, action: "ruleset-share", target: s.name, detail: `copy sent to ${to.email}` });
    return { ok: true, to: to.name || to.email, name: copy.name };
  });
  // A link that adds a copy of the mode for any teacher who opens it while signed in.
  app.get("/api/rule-sets/:id/link", { preHandler: requireUser }, async (req, reply) => {
    const s = visibleSet(req);
    if (!s) return reply.code(404).send({ error: "That mode doesn't exist any more." });
    return { token: modeLinkToken(s.id) };
  });
  const linkPreview = (s: { name: string; mode: string; sites: string[]; options: object; owner: string | null }) => {
    const from = s.owner ? (db.prepare("SELECT name FROM users WHERE email = ?").get(s.owner) as { name: string | null } | undefined) : undefined;
    return { name: s.name, mode: s.mode, sites: s.sites, options: s.options, from: s.owner ? from?.name || s.owner : "an admin" };
  };
  app.get("/api/mode-links/:token", { preHandler: requireUser }, async (req, reply) => {
    const s = ruleSetFromLinkToken((req.params as any).token);
    if (!s) return reply.code(404).send({ error: "This mode link doesn't work any more. The mode may have been deleted." });
    return { ...linkPreview(s), yours: s.owner === req.user!.email };
  });
  app.post("/api/mode-links/:token", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const s = ruleSetFromLinkToken((req.params as any).token);
    if (!s) return reply.code(404).send({ error: "This mode link doesn't work any more. The mode may have been deleted." });
    const copy = copyRuleSetTo(s, u.email);
    logActivity({ actor: u.email, action: "ruleset-share", target: s.name, detail: `added from a link (made by ${s.owner ?? "an admin"})` });
    return { ok: true, id: copy.id, name: copy.name };
  });

  // ---- join codes and Chromebooks in a class ----
  // A "students" code adds whoever types it; a "devices" code ties the Chromebook itself to the class (a classroom
  // cart). Codes are typed into the extension's pop-up and redeemed over the WebSocket (onJoin in index.ts).
  const kindOf = (k: unknown): JoinKind | null => (k === "students" || k === "devices" ? k : null);
  app.post("/api/classes/:id/join-code", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const c = loadClass(Number((req.params as any).id));
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const kind = kindOf((req.body as any)?.kind);
    if (!kind) return reply.code(400).send({ error: "kind must be students or devices" });
    const code = createJoinCode(c.id, kind, u.email);
    logActivity({ actor: u.email, action: "join-code", classId: c.id, target: kind === "devices" ? "Chromebook code" : "student code" });
    return code;
  });
  app.delete("/api/classes/:id/join-code/:kind", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const c = loadClass(Number((req.params as any).id));
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const kind = kindOf((req.params as any).kind);
    if (!kind) return reply.code(400).send({ error: "kind must be students or devices" });
    stopJoinCode(c.id, kind);
    return { ok: true };
  });
  app.delete("/api/classes/:id/devices/:deviceId", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const c = loadClass(Number((req.params as any).id));
    if (!c || !canEdit(u, c)) return reply.code(404).send({ error: "class not found" });
    const deviceId = String((req.params as any).deviceId);
    const label = getDevice(deviceId)?.label ?? deviceId;
    if (!removeDeviceFromClass(c.id, deviceId)) return reply.code(404).send({ error: "that Chromebook isn't in this class" });
    onRosterChange();
    logActivity({ actor: u.email, action: "device-remove", classId: c.id, target: label });
    return { ok: true };
  });
  app.patch("/api/devices/:deviceId", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const deviceId = String((req.params as any).deviceId);
    if (!canManageDevice(u, deviceId)) return reply.code(404).send({ error: "Chromebook not found" });
    const before = getDevice(deviceId)!.label;
    renameDevice(deviceId, (req.body as any)?.name);
    const after = getDevice(deviceId)!;
    if (after.label !== before) logActivity({ actor: u.email, action: "device-rename", target: after.label, detail: `was "${before}"` });
    onRosterChange();
    return after;
  });

  // ---- students teachers can pick from (seen on a Chromebook and/or imported from Google) ----
  app.get("/api/students", { preHandler: requireUser }, async (req) => {
    const q = (req.query ?? {}) as any;
    return searchStudents({ q: clean(q.q, 100), group: clean(q.group, 300) });
  });
  app.get("/api/students/groups", { preHandler: requireUser }, async () => listGroups());

  // ---- directory (students pulled from Google Admin OUs; see directory.ts and deploy/DIRECTORY.md) ----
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
  const directoryState = () => ({
    configured: directoryConfigured(),
    settings: getSettings(),
    status: getStatus(),
    key: { ...keySummary(), lockedByEnvironment: keyLockedByEnvironment() },
    adminEmail: directoryAdminEmail(),
    adminEmailLockedByEnvironment: !!process.env.DIRECTORY_ADMIN_EMAIL,
  });
  app.get("/api/directory/settings", { preHandler: requireAdmin }, async () => directoryState());

  // Upload the Google service-account key (the JSON file's text). Stored in the data folder, never sent back.
  app.put("/api/directory/key", { preHandler: requireAdmin, bodyLimit: 64 * 1024 }, async (req, reply) => {
    const text = (req.body as { key?: unknown } | undefined)?.key;
    if (typeof text !== "string" || !text.trim()) return reply.code(400).send({ error: "Choose the key file first." });
    try {
      saveServiceAccountKey(text);
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
    req.log.info({ by: req.user!.email }, "directory key uploaded");
    logActivity({ actor: req.user!.email, action: "settings", target: "Google directory key", detail: "uploaded" });
    return directoryState();
  });
  app.delete("/api/directory/key", { preHandler: requireAdmin }, async (req, reply) => {
    try {
      removeServiceAccountKey();
    } catch (e: any) {
      return reply.code(409).send({ error: e.message });
    }
    req.log.info({ by: req.user!.email }, "directory key removed");
    logActivity({ actor: req.user!.email, action: "settings", target: "Google directory key", detail: "removed" });
    return directoryState();
  });
  // The Google admin the sync acts as (needs permission to read users and org units).
  app.put("/api/directory/admin-email", { preHandler: requireAdmin }, async (req, reply) => {
    if (process.env.DIRECTORY_ADMIN_EMAIL)
      return reply.code(409).send({ error: "This is set by the server's environment (DIRECTORY_ADMIN_EMAIL). Change it there." });
    const email = normEmail(String((req.body as { email?: unknown } | undefined)?.email ?? ""));
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply.code(400).send({ error: "Enter an email address." });
    setConfig("DIRECTORY_ADMIN_EMAIL", email);
    logActivity({ actor: req.user!.email, action: "settings", target: "Google directory admin", detail: email || "(cleared)" });
    return directoryState();
  });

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
    logActivity({ actor: req.user!.email, action: "settings", target: "Google directory org units",
      detail: `${paths(b.studentOus).length} student OUs, ${paths(b.teacherOus).length} teacher OUs` });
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
  // `email` is the account id: a Google address for Google accounts, the username for local ones.
  app.get("/api/users", { preHandler: requireAdmin }, async () =>
    db
      .prepare(
        `SELECT email, name, role, username, google_email AS googleEmail,
                (password_hash IS NOT NULL) AS hasPassword, must_change_password AS mustChange
         FROM users ORDER BY role, email`,
      )
      .all(),
  );

  // Add teachers who will sign in with Google (by email).
  app.post("/api/users", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const emails = parseEmails(b.emails ?? b.email);
    if (!emails.length) return reply.code(400).send({ error: "no valid emails" });
    const ins = db.prepare("INSERT OR IGNORE INTO users (email, google_email, role, created_at) VALUES (?, ?, 'teacher', ?)");
    for (const e of emails)
      if (ins.run(e, e, Date.now()).changes) logActivity({ actor: req.user!.email, action: "user-create", target: e, detail: "teacher, Google sign-in" });
    return { added: emails };
  });

  // Add a teacher or admin who signs in with a username and password.
  app.post("/api/users/local", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    try {
      const id = await createLocalAccount({
        username: b.email ?? b.username, // the email address is the login name
        name: b.name,
        password: b.password,
        role: b.role,
        mustChange: b.mustChange === true,
        googleEmail: b.googleEmail,
      });
      logActivity({ actor: req.user!.email, action: "user-create", target: id, detail: cleanRole(b.role) });
      return { ok: true, id };
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // Admin sets someone's password (typing it in for them). `mustChange` decides whether they must pick their own next.
  app.post("/api/users/:email/password", { preHandler: requireAdmin }, async (req, reply) => {
    const id = normEmail(decodeURIComponent((req.params as any).email));
    const b = (req.body ?? {}) as any;
    try {
      await adminSetPassword(id, b.password, b.mustChange === true, b.username);
      logActivity({ actor: req.user!.email, action: "user-password", target: id, detail: b.mustChange === true ? "must change at next sign-in" : "" });
      return { ok: true };
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // Change someone's role, display name, or the Google address linked to their account.
  app.patch("/api/users/:email", { preHandler: requireAdmin }, async (req, reply) => {
    const id = normEmail(decodeURIComponent((req.params as any).email));
    const row = db.prepare("SELECT role, name, google_email AS g FROM users WHERE email = ?").get(id) as
      | { role: string; name: string | null; g: string | null }
      | undefined;
    if (!row) return reply.code(404).send({ error: "No such account." });
    const b = (req.body ?? {}) as any;

    let role = row.role;
    if (b.role !== undefined) {
      role = cleanRole(b.role);
      if (role !== "admin" && row.role === "admin" && adminCount() <= 1)
        return reply.code(400).send({ error: "There must be at least one admin." });
      if (role !== "admin" && id === req.user!.email)
        return reply.code(400).send({ error: "You can't remove your own admin access." });
    }
    const name = b.name !== undefined ? clean(b.name, 100) || null : row.name;
    let google = row.g;
    if (b.googleEmail !== undefined) {
      google = clean(b.googleEmail, 200) ? normEmail(clean(b.googleEmail, 200)) : null;
      if (google && !parseEmails(google).length) return reply.code(400).send({ error: "That Google email address is not valid." });
      if (google && db.prepare("SELECT 1 FROM users WHERE (google_email = ? OR email = ?) AND email != ?").get(google, google, id))
        return reply.code(409).send({ error: "That Google address already belongs to another account." });
    }
    db.prepare("UPDATE users SET role = ?, name = ?, google_email = ? WHERE email = ?").run(role, name, google, id);
    const by = req.user!.email;
    if (role !== row.role) logActivity({ actor: by, action: "user-role", target: id, detail: `${row.role} → ${role}` });
    if (google !== row.g) logActivity({ actor: by, action: "user-google", target: id, detail: google ? `linked ${google}` : "unlinked" });
    return { ok: true };
  });

  // ---- admin: Settings page ----
  // Server address, school name and the student key (the shared secret the Chromebook extension uses).
  const serverSettings = () => ({
    publicUrl: getConfig("PUBLIC_URL"),
    schoolName: getConfig("SCHOOL_NAME"),
    signinNotice: getSetting("ui.signinNotice") ?? "",
    defaultLook: getSetting("ui.defaultLook") ?? "light",
    studentKey: studentKey(),
    lockedByEnvironment: {
      publicUrl: !!process.env.PUBLIC_URL,
      schoolName: !!process.env.SCHOOL_NAME,
      studentKey: studentKeyLockedByEnvironment(),
    },
  });
  app.get("/api/settings/server", { preHandler: requireAdmin }, async () => serverSettings());

  app.put("/api/settings/server", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    // Each field is optional, so the School and Server sections of Settings can save separately.
    const locked = "is set by the server's environment (.env or Docker) and can't be changed here.";
    try {
      if (b.publicUrl !== undefined) {
        const url = cleanPublicUrl(b.publicUrl);
        if (process.env.PUBLIC_URL) {
          if (url !== getConfig("PUBLIC_URL")) return reply.code(409).send({ error: "The server address " + locked });
        } else {
          setConfig("PUBLIC_URL", url);
          logActivity({ actor: req.user!.email, action: "settings", target: "server address", detail: url || "(cleared)" });
        }
      }
      if (b.schoolName !== undefined) {
        const name = clean(b.schoolName, 100);
        if (process.env.SCHOOL_NAME) {
          if (name !== getConfig("SCHOOL_NAME")) return reply.code(409).send({ error: "The school name " + locked });
        } else setConfig("SCHOOL_NAME", name);
      }
      if (b.signinNotice !== undefined) setSetting("ui.signinNotice", String(b.signinNotice ?? "").trim().slice(0, 300));
      if (b.defaultLook !== undefined) {
        if (!["light", "dark", "auto"].includes(b.defaultLook)) return reply.code(400).send({ error: "choose light, dark or auto" });
        setSetting("ui.defaultLook", b.defaultLook);
      }
      if (b.schoolName !== undefined || b.signinNotice !== undefined || b.defaultLook !== undefined)
        logActivity({ actor: req.user!.email, action: "settings", target: "school" });
      return serverSettings();
    } catch (e) {
      return accountFailure(e, reply);
    }
  });

  // The school's logo: upload (a data: URL from the Settings page) or remove. See branding.ts.
  app.put("/api/settings/logo", { preHandler: requireAdmin, bodyLimit: 1024 * 1024 }, async (req, reply) => {
    try {
      const v = setLogo((req.body as any)?.dataUrl);
      logActivity({ actor: req.user!.email, action: "settings", target: "school logo", detail: "uploaded" });
      return { logoVersion: v };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  app.delete("/api/settings/logo", { preHandler: requireAdmin }, async (req) => {
    clearLogo();
    logActivity({ actor: req.user!.email, action: "settings", target: "school logo", detail: "removed" });
    return { logoVersion: 0 };
  });

  // Everything the admin needs to install the extension on Chromebooks through Google Admin.
  app.get("/api/settings/extension", { preHandler: requireAdmin }, async () => {
    const info = extensionInfo();
    const publicUrl = getConfig("PUBLIC_URL");
    const seen = db.prepare("SELECT COUNT(*) AS n FROM seen_students").get() as { n: number };
    return {
      ...info,
      publicUrl,
      policy: publicUrl ? policyFor(publicUrl) : null, // needs the server address to be set first
      studentsSeen: seen.n,
      connected: live.connectedVersions(),
      serverProtocol: SERVER_PROTOCOL,
    };
  });

  // Settings -> Chromebook health: every student's last known extension version (online or not), plus the last health
  // report of the ones connected right now (index.ts studentHealth).
  app.get("/api/settings/chromebooks", { preHandler: requireAdmin }, async () => live.studentHealth());
  // "Check for updates now": every connected Chromebook (extension 0.17.2+) asks Chrome for a new version right away.
  app.post("/api/settings/chromebooks/check-update", { preHandler: requireAdmin }, async (req) => {
    const r = live.requestUpdateChecks();
    logActivity({ actor: req.user!.email, action: "settings", target: "extension updates", detail: `check now: ${r.asked} Chromebook(s) asked` });
    return r;
  });

  // ---- how Chromebooks prove who they are (verified Google sign-in, device keys) ----
  // Public on purpose (the extension asks before it has any credentials): which Google client to ask for a sign-in token
  // with, and whether the server checks at all. A client ID is not a secret.
  app.get("/api/extension-config", async () => {
    const m = securitySettings();
    return m.verifyMode === "off" ? { verifyMode: "off" } : { verifyMode: m.verifyMode, clientId: m.verifyClientId };
  });
  app.get("/api/settings/security", { preHandler: requireAdmin }, async () => ({
    ...securitySettings(), extensionId: extensionInfo().id, allowedDomain: allowedDomain(),
  }));
  app.put("/api/settings/security", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const problem = saveSecuritySettings(b);
    if (problem) return reply.code(400).send({ error: problem });
    logActivity({ actor: req.user!.email, action: "settings", target: "Chromebook security",
      detail: `sign-in check ${securitySettings().verifyMode}, device keys ${securitySettings().deviceKeys ? "on" : "off"}, registration ${securitySettings().enrollmentOpen ? "open" : "closed"}` });
    return securitySettings();
  });
  app.get("/api/settings/device-keys", { preHandler: requireAdmin }, async () => listDeviceKeys());
  app.post("/api/settings/device-keys/:id/revoke", { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const dev = deviceIdOfKey(id);
    if (!dev || !revokeDeviceKey(id)) return reply.code(404).send({ error: "not found" });
    live.dropDevice(dev, 4411, "this Chromebook was blocked");
    logActivity({ actor: req.user!.email, action: "settings", target: "Device key revoked", detail: dev.slice(0, 8) });
    return { ok: true };
  });
  app.delete("/api/settings/device-keys/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const dev = deviceIdOfKey(id);
    if (!dev || !forgetDeviceKey(id)) return reply.code(404).send({ error: "not found" });
    live.dropDevice(dev, 4412, "unknown device key");
    logActivity({ actor: req.user!.email, action: "settings", target: "Device key removed", detail: dev.slice(0, 8) });
    return { ok: true };
  });

  // ---- screen pictures: how often, how big, how sharp (admins only; the server passes them to the extensions) ----
  app.get("/api/settings/screen", { preHandler: requireAdmin }, async () => ({ ...screenSettings(), presets: SCREEN_PRESETS }));
  app.put("/api/settings/screen", { preHandler: requireAdmin }, async (req) => {
    const b = (req.body ?? {}) as any;
    const next = saveScreenSettings(b);
    live.screenChanged();
    logActivity({ actor: req.user!.email, action: "settings", target: "Screen pictures", detail: `class grid every ${next.thumbMs} ms, zoomed every ${next.fullMs} ms` });
    return { ...next, presets: SCREEN_PRESETS };
  });

  // ---- message log: every teacher/student chat message, readable by admins only ----
  app.get("/api/chat-log", { preHandler: requireAdmin }, async (req) => {
    const q = (req.query ?? {}) as any;
    return { keepDays: chatLogDays(), archive: archiveInfo(), entries: listChatLog({ limit: Number(q.limit) || 100, before: Number(q.before) || undefined, student: q.student ? String(q.student).slice(0, 100) : undefined }) };
  });
  // The permanent text files (one per month). Download one to search it or hand it to an auditor.
  app.get("/api/chat-archive/:name", { preHandler: requireAdmin }, async (req, reply) => {
    const file = archivePath(String((req.params as any).name));
    if (!file) return reply.code(404).send({ error: "no such file" });
    logActivity({ actor: req.user!.email, action: "settings", target: "Message archive", detail: `downloaded ${(req.params as any).name}` });
    return reply.header("content-type", "text/plain; charset=utf-8").header("content-disposition", `attachment; filename="${(req.params as any).name}"`).send(fs.createReadStream(file));
  });
  app.put("/api/settings/chat-log", { preHandler: requireAdmin }, async (req) => {
    saveChatLogDays((req.body as any)?.keepDays);
    logActivity({ actor: req.user!.email, action: "settings", target: "Message log", detail: `keep ${chatLogDays()} days` });
    return { keepDays: chatLogDays() };
  });

  // ---- screenshots of students' screens (screenshots.ts). Admins review them; a teacher may only write the note on
  // their own. Every look at a picture is written to the activity log, because these are student records. ----
  app.get("/api/screenshots", { preHandler: requireAdmin }, async (req) => {
    const q = (req.query ?? {}) as any;
    const s = (v: unknown) => (v ? String(v).slice(0, 100) : undefined);
    return { keepDays: screenshotDays(), entries: listScreenshots({ limit: Number(q.limit) || 50, before: Number(q.before) || undefined, student: s(q.student), teacher: s(q.teacher) }) };
  });
  app.get("/api/screenshots/:id/image", { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const rec = getScreenshot(id), file = screenshotFile(id);
    if (!rec || !file) return reply.code(404).send({ error: "That screenshot is gone." });
    const download = (req.query as any)?.download === "1";
    logActivity({ actor: req.user!.email, action: "screenshot-view", classId: rec.classId, target: rec.student, detail: `#${id}${download ? " downloaded" : " viewed"}` });
    const name = `${rec.student.split("@")[0].replace(/[^\w.-]/g, "_")}_${new Date(rec.takenAt).toISOString().slice(0, 16).replace(/[T:]/g, "-")}UTC_${id}.jpg`;
    return reply.header("content-type", "image/jpeg").header("cache-control", "no-store")
      .header("content-disposition", `${download ? "attachment" : "inline"}; filename="${name}"`).send(fs.createReadStream(file));
  });
  app.put("/api/screenshots/:id/note", { preHandler: requireUser }, async (req, reply) => {
    const ok = setScreenshotNote(Number((req.params as any).id), { email: req.user!.email, admin: req.user!.role === "admin" }, String((req.body as any)?.note ?? ""));
    if (!ok) return reply.code(404).send({ error: "That screenshot is gone, or it isn't yours." });
    return { ok: true };
  });
  app.delete("/api/screenshots/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const gone = deleteScreenshot(Number((req.params as any).id));
    if (!gone) return reply.code(404).send({ error: "That screenshot is gone." });
    logActivity({ actor: req.user!.email, action: "screenshot-delete", classId: gone.classId, target: gone.student,
      detail: `#${gone.id} taken by ${gone.teacher} on ${new Date(gone.takenAt).toISOString()} (sha256 ${gone.sha256})` });
    return { ok: true };
  });
  app.put("/api/settings/screenshots", { preHandler: requireAdmin }, async (req) => {
    saveScreenshotDays((req.body as any)?.keepDays);
    logActivity({ actor: req.user!.email, action: "settings", target: "Screenshots", detail: `keep ${screenshotDays()} days` });
    return { keepDays: screenshotDays() };
  });

  // ---- concerning content: settings and the log. Admins only; teachers never get these. ----
  app.get("/api/settings/concerning", { preHandler: requireAdmin }, async () => concerningSettings());
  app.put("/api/settings/concerning", { preHandler: requireAdmin }, async (req) => {
    saveConcerningSettings((req.body ?? {}) as any);
    live.concerningChanged();
    logActivity({ actor: req.user!.email, action: "settings", target: "Concerning-content checks", detail: concerningSettings().enabled ? "on" : "off" });
    return concerningSettings();
  });
  app.get("/api/concerning", { preHandler: requireAdmin }, async (req) => {
    const q = (req.query ?? {}) as any;
    return listConcerning({ limit: Number(q.limit) || 100, before: Number(q.before) || undefined, email: q.email ? normEmail(String(q.email)) : undefined });
  });

  // ---- AI chatbot prompts (prompts.ts): off by default; the school must tell students and parents first. Admins only.
  // The page gets the settings and counts, never prompt text: flagged prompts are read on the Alerts page.
  app.get("/api/settings/prompts", { preHandler: requireAdmin }, async () => promptSettingsForPage());
  app.put("/api/settings/prompts", { preHandler: requireAdmin }, async (req) => {
    const before = promptSettingsForPage().enabled;
    const r = savePromptSettings(req.body ?? {});
    if (r.enabled !== before) live.promptsChanged();
    logActivity({ actor: req.user!.email, action: "settings", target: "AI chatbot prompts", detail: `${r.enabled ? "on" : "off"}, history kept ${r.keepDays ? `${r.keepDays} days` : "forever"}` });
    return promptSettingsForPage();
  });

  // ---- the Alerts page (counselor.ts): counselors and admins. Read-only, except marking an alert handled. ----
  app.get("/api/alerts", { preHandler: requireCounselor }, async (req) => {
    const q = (req.query ?? {}) as any;
    const o = { before: Number(q.before) || undefined, email: q.email ? normEmail(String(q.email)) : undefined, open: q.show !== "all" };
    return q.kind === "blocked" ? listBlockedAlerts(o) : listConcernAlerts(o);
  });
  // ---- History (records.ts): every kept AI chatbot message and search. Admins only (Brandon, Dec 17: not
  // counselors); each export goes in the activity log.
  const recordQuery = (q: any): RecordQuery => ({
    q: q.q ? String(q.q) : undefined, email: q.email ? String(q.email) : undefined, site: q.site ? String(q.site) : undefined,
    from: q.from ? String(q.from) : undefined, to: q.to ? String(q.to) : undefined, before: Number(q.before) || undefined,
  });
  app.get("/api/records/prompts", { preHandler: requireAdmin }, async (req) => listPrompts(recordQuery(req.query ?? {})));
  app.get("/api/records/searches", { preHandler: requireAdmin }, async (req) => listSearchRecords(recordQuery(req.query ?? {})));
  app.get("/api/records/sites", { preHandler: requireAdmin }, async () => recordSites());
  // Student lookup (Alerts -> Student lookup): counselors and admins, ONE student at a time by exact email. Opening a
  // student and exporting one are both written to the activity log.
  app.get("/api/records/find", { preHandler: requireCounselor }, async (req) => findStudents((req.query as any)?.q));
  app.get("/api/records/student", { preHandler: requireCounselor }, async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const t = studentTimeline({ email: String(q.email ?? ""), q: q.q, from: q.from, to: q.to, type: q.type, before: q.before });
    if (!t) return reply.code(400).send({ error: "Pick one student." });
    if (!q.before) logActivity({ actor: req.user!.email, action: "records-lookup", target: t.email, detail: "Opened the student's search and AI chatbot history" });
    return t;
  });
  app.get("/api/records/student/export", { preHandler: requireCounselor }, async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const r = exportStudentCsv({ email: String(q.email ?? ""), q: q.q, from: q.from, to: q.to, type: q.type });
    if (!r) return reply.code(400).send({ error: "Pick one student." });
    logActivity({ actor: req.user!.email, action: "records-export", target: "Student history", detail: `student ${normEmail(String(q.email))}${q.from || q.to ? `, ${q.from || "start"} to ${q.to || "today"}` : ""}` });
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="${r.filename}"`).header("Cache-Control", "no-store");
    return reply.send(r.stream);
  });
  app.get("/api/records/:kind/export", { preHandler: requireAdmin }, async (req, reply) => {
    const kind = (req.params as any).kind;
    if (kind !== "prompts" && kind !== "searches") return reply.code(404).send({ error: "Unknown history." });
    const q = (req.query ?? {}) as any;
    const shape = q.shape === "summary" ? "summary" : "rows";
    const o = recordQuery(q);
    const { stream, filename } = exportCsv(kind, shape, o);
    logActivity({ actor: req.user!.email, action: "records-export", target: kind === "prompts" ? "AI chatbot history" : "Search history", detail: exportDetail(kind, shape, o) });
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="${filename}"`).header("Cache-Control", "no-store");
    return reply.send(stream);
  });
  app.get("/api/alerts/count", { preHandler: requireCounselor }, async () => ({ concern: openConcernCount() }));
  app.post("/api/alerts/:kind/:id", { preHandler: requireCounselor }, async (req, reply) => {
    const p = req.params as any;
    const b = (req.body ?? {}) as any;
    const kind = p.kind === "blocked" ? "blocked" : p.kind === "concern" ? "concern" : null;
    const id = Number(p.id);
    if (!kind || !Number.isInteger(id)) return reply.code(400).send({ error: "Unknown alert." });
    const handled = b.handled !== false;
    if (!setHandled(kind, id, handled, req.user!.email, b.note)) return reply.code(404).send({ error: "That alert is no longer kept." });
    logActivity({ actor: req.user!.email, action: "alert-handled", target: `${kind === "blocked" ? "Blocked site" : "Concerning search"} #${id}`, detail: handled ? "handled" : "not handled" });
    return { ok: true };
  });

  // ---- Alert emails (alert-email.ts). The sender account is admin only; its password is write-only. Each counselor
  // or admin picks their own emails on the Alerts page. Emails carry no student details.
  app.get("/api/settings/email", { preHandler: requireAdmin }, async () => senderForPage());
  app.put("/api/settings/email", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    try {
      const r = saveSender(b);
      logActivity({ actor: req.user!.email, action: "settings", target: "Alert emails", detail: `sender ${r.from || "none"}${typeof b.password === "string" && b.password.trim() ? ", new app password" : ""}${b.clearPassword === true ? ", password removed" : ""}` });
      return r;
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  let lastTest = 0;
  const testLimited = () => { const now = Date.now(); if (now - lastTest < 10_000) return true; lastTest = now; return false; };
  app.post("/api/settings/email/test", { preHandler: requireAdmin }, async (req, reply) => {
    const to = String(((req.body ?? {}) as any).to || addressOf(req.user!.email));
    if (testLimited()) return reply.code(429).send({ error: "Wait a few seconds before sending another test." });
    try {
      await sendTest(to);
      return { ok: true, to };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  app.get("/api/alerts/email", { preHandler: requireCounselor }, async (req) => prefsForPage(req.user!.email));
  app.put("/api/alerts/email", { preHandler: requireCounselor }, async (req) => {
    const r = savePrefs(req.user!.email, (req.body ?? {}) as any);
    logActivity({ actor: req.user!.email, action: "settings", target: "My alert emails", detail: r.enabled ? `on, ${r.which === "high" ? "High only" : "every alert"}, ${r.timing === "now" ? "right away" : r.timing === "15m" ? "every 15 minutes" : `daily at ${r.dailyAt}`}${r.quietOn ? `, quiet ${r.quietStart}-${r.quietEnd}` : ""}` : "off" });
    return r;
  });
  app.post("/api/alerts/email/test", { preHandler: requireCounselor }, async (req, reply) => {
    if (testLimited()) return reply.code(429).send({ error: "Wait a few seconds before sending another test." });
    const to = addressOf(req.user!.email);
    try {
      await sendTest(to);
      return { ok: true, to };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // The AI check of recorded searches (ai-check.ts): settings (the API key is write-only), run now, try one search,
  // and the record of every batch sent, so an admin can see exactly what text left the server.
  app.get("/api/settings/concerning/ai", { preHandler: requireAdmin }, async () => aiSettingsForPage());
  app.put("/api/settings/concerning/ai", { preHandler: requireAdmin }, async (req) => {
    const r = saveAiSettings(req.body ?? {});
    logActivity({ actor: req.user!.email, action: "settings", target: "Safety alerts AI check", detail: `${r.provider}${r.provider === "local" ? ` ${r.localModel} at ${localAiUrl(r)}` : ""}, cutoff ${r.threshold}` });
    return r;
  });
  // The local AI's model list, from the address on the form (not saved yet), to check it can be reached.
  app.post("/api/settings/concerning/ai/local-models", { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return await listLocalModels(req.body ?? {});
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  app.get("/api/settings/concerning/ai/batches", { preHandler: requireAdmin }, async (req) => listBatches(Number((req.query as any)?.limit) || 50));
  app.post("/api/settings/concerning/ai/run", { preHandler: requireAdmin }, async () => runAiCheck());
  app.post("/api/settings/concerning/ai/try", { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return await tryAiCheck(String((req.body as any)?.text ?? ""));
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // Imported word lists for the safety alerts (from a web address, refreshed nightly, or pasted / uploaded once).
  // See "imported lists" in concerning.ts. Each change re-sends the word lists to every Chromebook (concerningChanged).
  app.get("/api/settings/concerning/sources", { preHandler: requireAdmin }, async () => listSources());
  app.get("/api/settings/concerning/sources/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const words = sourceWords(Number((req.params as any).id));
    return words ? { words } : reply.code(404).send({ error: "No such list." });
  });
  app.post("/api/settings/concerning/sources", { preHandler: requireAdmin, bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    try {
      const src = await addSource(req.body, req.user!.email);
      live.concerningChanged();
      logActivity({ actor: req.user!.email, action: "settings", target: "Safety alert lists", detail: `added "${src.name}" to ${src.category} (${src.count} words)` });
      return src;
    } catch (e) {
      if (e instanceof SourceError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });
  app.post("/api/settings/concerning/sources/:id/refresh", { preHandler: requireAdmin }, async (req) => {
    await refreshSource(Number((req.params as any).id));
    live.concerningChanged();
    return listSources();
  });
  app.delete("/api/settings/concerning/sources/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const name = listSources().find((x) => x.id === id)?.name;
    if (!deleteSource(id)) return reply.code(404).send({ error: "No such list." });
    live.concerningChanged();
    logActivity({ actor: req.user!.email, action: "settings", target: "Safety alert lists", detail: `removed "${name}"` });
    return { ok: true };
  });

  // Database backups (made daily by the server itself; see backup.ts).
  const backupState = () => ({ enabled: backupsEnabled(), folder: backupDir(), backups: listBackups() });
  app.get("/api/settings/backups", { preHandler: requireAdmin }, async () => backupState());
  app.post("/api/settings/backups", { preHandler: requireAdmin }, async (_req, reply) => {
    if (!backupsEnabled()) return reply.code(409).send({ error: "Backups are turned off on this server (BACKUPS=off)." });
    try {
      runBackup();
      pruneBackups();
    } catch (e: any) {
      return reply.code(500).send({ error: `Backup failed: ${e?.message ?? e}` });
    }
    return backupState();
  });
  // Download a backup, so an admin can keep a copy somewhere other than this server.
  app.get("/api/settings/backups/:name", { preHandler: requireAdmin }, async (req, reply) => {
    const p = backupPath((req.params as { name: string }).name);
    if (!p) return reply.code(404).send({ error: "no such backup" });
    return reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Disposition", `attachment; filename="${path.basename(p)}"`)
      .header("Cache-Control", "no-store")
      .send(fs.createReadStream(p));
  });

  // Replace the student key. Every Chromebook disconnects until its Google Admin policy has the new key.
  app.post("/api/settings/student-key/rotate", { preHandler: requireAdmin }, async (_req, reply) => {
    if (studentKeyLockedByEnvironment())
      return reply.code(409).send({ error: "The student key is set by the server's environment (.env or Docker). Change it there." });
    rotateStudentKey();
    live.onStudentKeyChange();
    logActivity({ actor: _req.user!.email, action: "settings", target: "student key", detail: "new key made" });
    return serverSettings();
  });

  // Google sign-in is optional. An admin can connect it here at any time; an environment variable, if set, wins.
  app.get("/api/settings/google", { preHandler: requireAdmin }, async () => ({
    clientId: googleClientId(),
    domain: allowedDomain(),
    lockedByEnvironment: { clientId: !!process.env.GOOGLE_CLIENT_ID, domain: !!process.env.ALLOWED_DOMAIN },
  }));

  app.put("/api/settings/google", { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const clientId = clean(b.clientId, 200);
    const domain = clean(b.domain, 100).toLowerCase();
    if (clientId && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId))
      return reply.code(400).send({ error: "That doesn't look like a Google client ID (it should end in .apps.googleusercontent.com)." });
    if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain))
      return reply.code(400).send({ error: "The domain should look like yourschool.org." });
    if (process.env.GOOGLE_CLIENT_ID || process.env.ALLOWED_DOMAIN)
      return reply.code(409).send({ error: "These are set by the server's environment (.env or Docker) and can't be changed here." });
    setConfig("GOOGLE_CLIENT_ID", clientId);
    setConfig("ALLOWED_DOMAIN", domain);
    logActivity({ actor: req.user!.email, action: "settings", target: "Google sign-in", detail: clientId ? `on, domain ${domain || "any"}` : "off" });
    return { clientId: googleClientId(), domain: allowedDomain() };
  });

  // Remove an account. Refused for yourself, for the last admin, and for anyone who still owns classes.
  app.delete("/api/users/:email", { preHandler: requireAdmin }, async (req, reply) => {
    const email = normEmail(decodeURIComponent((req.params as any).email));
    if (email === req.user!.email) return reply.code(400).send({ error: "you can't remove yourself" });
    const target = db.prepare("SELECT role FROM users WHERE email = ?").get(email) as { role: string } | undefined;
    if (target?.role === "admin" && adminCount() <= 1) return reply.code(400).send({ error: "There must be at least one admin." });
    const owns = db.prepare("SELECT COUNT(*) AS n FROM classes WHERE owner_email = ?").get(email) as { n: number };
    if (owns.n > 0)
      return reply.code(409).send({ error: `They still own ${owns.n} class(es). Reassign or delete those first.` });
    db.prepare("DELETE FROM users WHERE email = ?").run(email);
    if (target) logActivity({ actor: req.user!.email, action: "user-remove", target: email, detail: target.role });
    return { ok: true };
  });

  // ---- activity log ----
  // Admins see everything; teachers see their own actions and anything about their own classes.
  app.get("/api/activity", { preHandler: requireUser }, async (req) => {
    const q = (req.query ?? {}) as Record<string, string>;
    const entries = listActivity(req.user!, {
      before: Number(q.before) || undefined,
      limit: Number(q.limit) || undefined,
      classId: Number(q.classId) || undefined,
      action: q.action ? clean(q.action, 400) : undefined,
      since: Number(q.since) || undefined,
    });
    return { entries, keepDays: activityKeepDays() };
  });
}
