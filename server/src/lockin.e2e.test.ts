// End-to-end test of "Lock in Chromebooks" (claims.ts) for two classes sharing one Chromebook cart. Like
// chat-off.e2e.test.ts it starts its OWN throwaway server and talks to it over the real WebSockets.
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


test("lock in: two classes sharing one cart; each teacher only sees and controls the Chromebooks they locked in", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lockin-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const key = randomBytes(12).toString("hex");
  const admin = "admin@e2e.local", ta = "smith@e2e.local", tb = "lee@e2e.local";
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
    const add = await fetch(base + "/api/users", { method: "POST", headers: { "content-type": "application/json", cookie: adminCookie }, body: JSON.stringify({ emails: `${ta}, ${tb}` }) });
    assert.ok(add.ok, "teachers added");
    const cookieA = await loginAs(ta), cookieB = await loginAs(tb);
    const post = async (cookie: string, url: string, body: object) => {
      const r = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
      assert.ok(r.ok, url + " " + r.status);
      return r.json() as Promise<any>;
    };
    const classA = (await post(cookieA, "/api/classes", { name: "Science" })).id as number;
    const classB = (await post(cookieB, "/api/classes", { name: "Math" })).id as number;
    const codeA = (await post(cookieA, `/api/classes/${classA}/join-code`, { kind: "devices" })).code as string;
    const codeB = (await post(cookieB, `/api/classes/${classB}/join-code`, { kind: "devices" })).code as string;

    const teacher = async (cookie: string, classId: number) => {
      const c = client(`ws://127.0.0.1:${port}/ws/teacher`, { headers: { Cookie: cookie, Origin: base } });
      socks.push(c.ws);
      await c.open;
      c.send({ type: "watch", classId });
      return c;
    };
    const A = await teacher(cookieA, classA), B = await teacher(cookieB, classB);
    // One cart: each Chromebook is tied to both classes (its Chromebook code typed for each).
    const kids: Record<string, ReturnType<typeof client>> = {};
    const kidOn = async (n: number) => {
      const q = new URLSearchParams({ deviceId: `ext-${n}`, email: `kid${n}@e2e.local`, hw: `cart-${n}`, group: "", proto: "1", ext: "0.22.0" });
      const k = client(`ws://127.0.0.1:${port}/ws/student?${q}`, { protocols: ["classroom", key] });
      socks.push(k.ws);
      await k.open;
      for (const code of [codeA, codeB]) {
        k.send({ type: "join", id: code, code });
        const r = await k.waitFor((m) => m.type === "joinResult" && m.id === code);
        assert.equal(r.ok, true, "join " + JSON.stringify(r));
      }
      kids[n] = k;
    };
    const lastOf = async (c: ReturnType<typeof client>, type: string) => { await sleep(250); return c.got.filter((m) => m.type === type).at(-1); };
    const seen = async (c: ReturnType<typeof client>) => ((await lastOf(c, "presence"))?.students ?? []).map((s: any) => s.email).sort();

    // Ms. Smith's students sit down first and she locks in.
    await kidOn(1); await kidOn(2);
    assert.deepEqual(await seen(B), ["kid1@e2e.local", "kid2@e2e.local"], "before lock in, both teachers see the whole cart");
    A.send({ type: "lockIn", classId: classA });
    assert.equal((await A.waitFor((m) => m.type === "lockedIn")).count, 2);
    assert.deepEqual(await seen(B), [], "Mr. Lee no longer sees her Chromebooks");
    let cb = await lastOf(B, "claims");
    assert.equal(cb.elsewhere.length, 2);
    assert.equal(cb.elsewhere[0].by, ta);
    assert.match(cb.elsewhere[0].className, /Science/);

    // Mr. Lee's students sit down; he locks in and gets only the leftovers.
    await kidOn(3); await kidOn(4);
    assert.deepEqual(await seen(A), ["kid1@e2e.local", "kid2@e2e.local", "kid3@e2e.local", "kid4@e2e.local"], "not locked in yet: still on both");
    assert.equal((await lastOf(A, "claims")).free, 2, "her button offers the 2 new ones");
    B.send({ type: "lockIn", classId: classB });
    assert.equal((await B.waitFor((m) => m.type === "lockedIn")).count, 2);
    assert.deepEqual(await seen(A), ["kid1@e2e.local", "kid2@e2e.local"]);
    assert.deepEqual(await seen(B), ["kid3@e2e.local", "kid4@e2e.local"]);
    const ca = await lastOf(A, "claims");
    assert.deepEqual([ca.mine.sort(), ca.free, ca.elsewhere.length], [["cart-1", "cart-2"], 0, 2]);

    // His class lock reaches only his Chromebooks.
    for (const k of Object.values(kids)) k.got.length = 0;
    B.send({ type: "lock", classId: classB, locked: true, message: "Eyes up" });
    await kids[3].waitFor((m) => m.type === "lock" && m.locked);
    await kids[4].waitFor((m) => m.type === "lock" && m.locked);
    await sleep(300);
    assert.equal(kids[1].got.some((m) => m.type === "lock" && m.locked), false, "her students aren't locked by his class");
    B.send({ type: "lock", classId: classB, locked: false });
    await kids[3].waitFor((m) => m.type === "lock" && !m.locked);

    // He lets go of one ("Not in my class"): it is on both classes again.
    B.send({ type: "lockInRelease", classId: classB, hw: "cart-4" });
    await sleep(200);
    assert.deepEqual(await seen(A), ["kid1@e2e.local", "kid2@e2e.local", "kid4@e2e.local"]);

    // She ends class: her Chromebooks go back to the cart, so he sees them again.
    A.send({ type: "endClass", classId: classA });
    await A.waitFor((m) => m.type === "ended");
    assert.deepEqual(await seen(B), ["kid1@e2e.local", "kid2@e2e.local", "kid3@e2e.local", "kid4@e2e.local"]);
    assert.equal((await lastOf(B, "claims")).elsewhere.length, 0);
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
