// End-to-end test of "student chat off" (node:test, run through tsx; part of npm test). Starts its OWN throwaway
// server (temporary data folder, random port, dev login), so it never touches classroom.db. It talks to it like the
// teacher dashboard (app.js) and the extension (background.js) do, over the real WebSockets.
//
// Rule tested: chat on = a student can send any number of messages. Chat off = they can't start one; a one-to-one
// message from the teacher lets them send exactly ONE reply (teacher messages don't stack); a class announcement
// doesn't. The lock screen's "Message my teacher" follows the same rule, and "Request to unlock" isn't affected.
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

test("student chat off: one reply per teacher message, lock screen too; chat on: unlimited", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "chatoff-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const key = randomBytes(12).toString("hex");
  const admin = "admin@e2e.local", student = "kid@e2e.local";
  // node itself with tsx's loader (not the tsx wrapper, whose child would outlive a kill and keep the port).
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
    const login = await fetch(base + "/api/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: admin }) });
    assert.ok(login.ok, "dev login");
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const mk = async (name: string) => {
      const r = await fetch(base + "/api/classes", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ name, students: student }) });
      assert.ok(r.ok, "class create");
      return (await r.json()).id as number;
    };
    const classA = await mk("Period 1"), classB = await mk("Period 2"); // the student is in two classes

    const teacher = client(`ws://127.0.0.1:${port}/ws/teacher`, { headers: { Cookie: cookie, Origin: base } });
    socks.push(teacher.ws);
    await teacher.open;
    teacher.send({ type: "watch", classId: classA });
    const q = new URLSearchParams({ deviceId: "e2e-1", email: student, group: "", proto: "1", ext: "0.22.0" });
    const kid = client(`ws://127.0.0.1:${port}/ws/student?${q}`, { protocols: ["classroom", key] });
    socks.push(kid.ws);
    await kid.open;
    await sleep(300);

    // Chat on: unlimited (5 in a row; the rate limit is 6 a minute).
    assert.equal((await kid.state())?.allowed, true);
    for (let i = 0; i < 5; i++) assert.equal((await kid.chat("hi " + i)).ok, true, "chat on, message " + i);
    await teacher.waitFor((m) => m.type === "chat" && m.msg.text === "hi 4"); // delivered to the class's teacher
    kid.ws.close();
    await sleep(200);
    // A fresh connection (fresh rate limit) for the chat-off part.
    const q2 = new URLSearchParams({ deviceId: "e2e-2", email: student, group: "", proto: "1", ext: "0.22.0" });
    const kid2 = client(`ws://127.0.0.1:${port}/ws/student?${q2}`, { protocols: ["classroom", key] });
    socks.push(kid2.ws);
    await kid2.open;
    await sleep(300);

    // Chat off for period 1 (the student is still in period 2, where it's on: that must not let them through).
    teacher.send({ type: "chatControl", scope: "class", classId: classA, off: true });
    await sleep(200);
    let s = await kid2.state();
    assert.deepEqual([s?.allowed, s?.once], [false, false]);
    let r = await kid2.chat("can I?");
    assert.equal(r.ok, false);
    assert.equal(r.chatOff, true);
    assert.match(r.error, /reply once when your teacher messages you/);
    assert.equal((await kid2.chat("reply path", "reply")).ok, false); // the message window's reply path too

    // A class announcement doesn't open replies.
    teacher.send({ type: "announce", classId: classA, message: "Everyone: read page 4" });
    await sleep(200);
    assert.equal((await kid2.chat("about page 4")).ok, false);

    // Teacher writes one-to-one: exactly one reply.
    teacher.send({ type: "chat", email: student, text: "Are you done?" });
    s = await kid2.state();
    assert.deepEqual([s?.allowed, s?.once], [true, true]);
    r = await kid2.chat("Yes", "reply");
    assert.equal(r.ok, true);
    assert.equal(r.delivered, true);
    await teacher.waitFor((m) => m.type === "chat" && m.msg.text === "Yes");
    s = await kid2.state();
    assert.equal(s?.allowed, false); // locked again
    assert.equal((await kid2.chat("and another thing")).ok, false); // second reply refused

    // Two teacher messages in a row still give one reply.
    teacher.send({ type: "chat", email: student, text: "One" });
    teacher.send({ type: "chat", email: student, text: "Two" });
    await sleep(200);
    assert.equal((await kid2.chat("ok")).ok, true);
    assert.equal((await kid2.chat("ok again")).ok, false);

    // Lock screen: no "Message my teacher" while off; after a teacher message it shows, the reply locks it again.
    teacher.send({ type: "lock", classId: classA, locked: true, message: "Eyes up" });
    let lock = await kid2.waitFor((m) => m.type === "lock" && m.locked);
    assert.equal(lock.chat, false);
    const ask = await (async () => { kid2.send({ type: "unlockAsk", id: 99 }); return kid2.waitFor((m) => m.type === "unlockAskResult"); })();
    assert.equal(ask.ok, true); // "Request to unlock" isn't a chat: not affected
    assert.equal((await kid2.chat("from the lock screen")).ok, false);
    teacher.send({ type: "chat", email: student, text: "What do you need?" });
    lock = await kid2.waitFor((m) => m.type === "lock" && m.locked);
    assert.equal(lock.chat, true);
    assert.equal((await kid2.chat("bathroom please")).ok, true);
    lock = await kid2.waitFor((m) => m.type === "lock" && m.locked);
    assert.equal(lock.chat, false);
    assert.equal((await kid2.chat("please?")).ok, false);
    teacher.send({ type: "lock", classId: classA, locked: false });
    await kid2.waitFor((m) => m.type === "lock" && !m.locked);

    // Chat back on: unlimited again.
    teacher.send({ type: "chatControl", scope: "class", classId: classA, off: false });
    s = await kid2.state();
    assert.deepEqual([s?.allowed, s?.once], [true, false]);
    assert.equal((await kid2.chat("thanks")).ok, true);
    void classB;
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
