// End-to-end test of an admin's "watch only" (index.ts, lookingOnly / requestClassesFor): an admin looking at a
// teacher's class changes nothing and gets none of its unblock requests or messages. Like lockin.e2e.test.ts it
// starts its OWN throwaway server and talks to it over the real WebSockets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A WebSocket that remembers what arrived, so a test can wait for a message of some type. */
function client(url: string, opts: { protocols?: string[]; headers?: Record<string, string> }) {
  const ws = new WebSocket(url, opts.protocols ?? [], { headers: opts.headers });
  const got: any[] = [];
  ws.on("message", (d) => { try { got.push(JSON.parse(d.toString())); } catch { /* not JSON */ } });
  const open = new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  let seq = 0;
  async function waitFor(pred: (m: any) => boolean, ms = 4000) {
    const end = Date.now() + ms;
    for (;;) {
      const i = got.findIndex(pred);
      if (i >= 0) return got.splice(i, 1)[0];
      if (Date.now() > end) throw new Error("timed out waiting; got " + JSON.stringify(got.map((m) => m.type)));
      await sleep(20);
    }
  }
  return {
    ws, got, open, waitFor,
    send: (m: object) => ws.send(JSON.stringify(m)),
    /** Sends a student chat/reply and returns the server's chatResult. */
    async chat(text: string, type = "chat") {
      const id = ++seq;
      ws.send(JSON.stringify({ type, id, text }));
      return waitFor((m) => m.type === "chatResult" && m.id === id);
    },
    /** The latest chatState sent so far (or after waiting a moment). */
    async state() { await sleep(150); const s = got.filter((m) => m.type === "chatState").at(-1); return s; },
  };
}


test("watch only: an admin can look at a teacher's class but not change it, and its requests stay with the teacher", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchonly-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const key = randomBytes(12).toString("hex");
  const admin = "admin@e2e.local", ta = "smith@e2e.local";
  const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, DB_PATH: path.join(dir, "classroom.db"), MESSAGE_ARCHIVE_DIR: path.join(dir, "arch"),
      DEV_LOGIN: "true", ADMIN_EMAILS: admin, STUDENT_KEY: key, COOKIE_SECURE: "false", ALLOWED_DOMAIN: "", GOOGLE_CLIENT_ID: "", LOG_LEVEL: "silent" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errText = "";
  server.stderr?.on("data", (d) => { errText = (errText + d).slice(-4000); });
  const base = `http://127.0.0.1:${port}`;
  const socks: WebSocket[] = [];
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + "/health")).ok) break; } catch { /* starting */ }
      if (i > 150) throw new Error("test server did not start");
      await sleep(200);
    }
    const loginAs = async (email: string) => {
      const r = await fetch(base + "/api/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
      assert.ok(r.ok, "dev login " + email);
      return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    };
    const adminCookie = await loginAs(admin);
    const add = await fetch(base + "/api/users", { method: "POST", headers: { "content-type": "application/json", cookie: adminCookie }, body: JSON.stringify({ emails: ta }) });
    assert.ok(add.ok, "teacher added");
    const cookieA = await loginAs(ta);
    const post = async (cookie: string, url: string, body: object) => {
      const r = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
      assert.ok(r.ok, url + " " + r.status);
      return r.json() as Promise<any>;
    };
    const classA = (await post(cookieA, "/api/classes", { name: "Science" })).id as number;
    const code = (await post(cookieA, `/api/classes/${classA}/join-code`, { kind: "devices" })).code as string;
    const dash = async (cookie: string) => {
      const c = client(`ws://127.0.0.1:${port}/ws/teacher`, { headers: { Cookie: cookie, Origin: base } });
      socks.push(c.ws);
      await c.open;
      return c;
    };
    const lastOf = async (c: ReturnType<typeof client>, type: string) => { await sleep(250); return c.got.filter((m) => m.type === type).at(-1); };

    const A = await dash(cookieA);
    assert.deepEqual(await A.waitFor((m) => m.type === "watchOnly"), { type: "watchOnly", on: false, can: false }, "teachers are never watch only");
    A.send({ type: "watch", classId: classA });
    const q = new URLSearchParams({ deviceId: "ext-1", email: "kid1@e2e.local", hw: "cb-1", group: "", proto: "1", ext: "0.22.0" });
    const kid = client(`ws://127.0.0.1:${port}/ws/student?${q}`, { protocols: ["classroom", key] });
    socks.push(kid.ws);
    await kid.open;
    kid.send({ type: "join", id: code, code });
    assert.equal((await kid.waitFor((m) => m.type === "joinResult")).ok, true);
    A.send({ type: "rules", classId: classA, mode: "allow", name: "Lesson", sites: ["example.com"] });
    await kid.waitFor((m) => m.type === "rules" && m.mode === "allow");

    // The admin opens the teacher's class: watch only is on by default.
    const ADM = await dash(adminCookie);
    assert.equal((await ADM.waitFor((m) => m.type === "watchOnly")).on, true);
    ADM.send({ type: "watch", classId: classA });
    await ADM.waitFor((m) => m.type === "lastFrames");
    kid.got.length = 0;
    for (const cmd of [{ type: "lock", classId: classA, locked: true }, { type: "rules", classId: classA, mode: "off" }, { type: "endClass", classId: classA }]) {
      ADM.send(cmd);
      assert.match((await ADM.waitFor((m) => m.type === "error")).error, /Watch only/, cmd.type + " refused");
    }
    await sleep(300);
    assert.equal(kid.got.some((m) => m.type === "lock" || (m.type === "rules" && m.mode === "off")), false, "nothing reached the Chromebook");

    // A student asks to unblock a site: only the teacher gets it.
    kid.send({ type: "unblockRequest", id: 1, url: "https://docs.google.com/x", reason: "for the quiz" });
    assert.equal((await kid.waitFor((m) => m.type === "unblockResult")).to, "teacher");
    assert.equal((await lastOf(A, "unblockRequests")).requests.length, 1, "the teacher has the request");
    assert.equal((await lastOf(ADM, "unblockRequests")).requests.length, 0, "the watching admin doesn't");
    const reqId = (await lastOf(A, "unblockRequests")).requests[0].id;
    ADM.send({ type: "unblockAnswer", id: reqId, answer: "class" });
    assert.ok(await ADM.waitFor((m) => m.type === "error"), "the admin can't answer it");

    // A student message goes to the teacher only.
    assert.equal((await kid.chat("help please")).delivered, true);
    await A.waitFor((m) => m.type === "chat" && m.msg.text === "help please");
    await sleep(200);
    assert.equal(ADM.got.some((m) => m.type === "chat"), false, "the watching admin doesn't get messages");

    // The teacher leaves; the admin takes control and now covers the class (teacher first: only with no teacher signed in).
    A.ws.terminate();
    await sleep(200);
    ADM.send({ type: "watchOnly", on: false });
    assert.equal((await ADM.waitFor((m) => m.type === "watchOnly")).on, false);
    assert.equal((await lastOf(ADM, "unblockRequests")).requests.length, 1, "with the teacher gone, the admin in control gets it");
    ADM.send({ type: "lock", classId: classA, locked: true });
    await kid.waitFor((m) => m.type === "lock" && m.locked);
  } catch (e) {
    if (errText) console.error("server stderr:\n" + errText);
    throw e;
  } finally {
    for (const w of socks) try { w.terminate(); } catch { /* gone */ }
    server.kill("SIGKILL");
    await sleep(100);
    rmSync(dir, { recursive: true, force: true });
  }
});
