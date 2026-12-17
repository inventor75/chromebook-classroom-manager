// End-to-end test of AI chatbot prompts (prompts.ts; node:test via tsx, part of npm test). Starts its OWN throwaway
// server (temporary data folder, random port, dev login), so it never touches classroom.db, and talks to it like the
// dashboard (app.js) and the extension (background.js) do.
//
// Tested: off by default (a prompt sent anyway is dropped); an admin turns it on and connected Chromebooks are told;
// a flagged prompt shows on the Alerts page with its whole text; the watching teacher gets nothing; turning it off
// tells the Chromebooks and keeps what was recorded; the History tab lists every prompt and the admin's CSV export has
// them (one row each, or a summary per student), with a teacher refused.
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

test("AI chatbot prompts: off by default, admin turns on, flagged ones reach Alerts only", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "prompts-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const key = randomBytes(12).toString("hex");
  const admin = "admin@e2e.local", student = "kid@e2e.local";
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
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const api = async (method: string, url: string, body?: object) => {
      const r = await fetch(base + url, { method, headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
      assert.ok(r.ok, `${method} ${url}: ${r.status}`);
      return r.json();
    };
    const cls = await api("POST", "/api/classes", { name: "Period 1", students: student });
    const teacher = client(`ws://127.0.0.1:${port}/ws/teacher`, { headers: { Cookie: cookie, Origin: base } });
    socks.push(teacher.ws);
    await teacher.open;
    teacher.send({ type: "watch", classId: cls.id });
    const q = new URLSearchParams({ deviceId: "e2e-p1", email: student, group: "", proto: "1", ext: "0.23.0" });
    const kid = client(`ws://127.0.0.1:${port}/ws/student?${q}`, { protocols: ["classroom", key] });
    socks.push(kid.ws);
    await kid.open;
    assert.equal((await kid.waitFor((m) => m.type === "aiPrompts")).on, false, "off by default");

    kid.send({ type: "aiPrompt", site: "chatgpt.com", text: "i want to kill myself" });
    await sleep(300);
    assert.equal((await api("GET", "/api/settings/prompts")).lastWeek, 0, "dropped while off");

    await api("PUT", "/api/settings/prompts", { enabled: true, keepDays: 365 });
    assert.equal((await kid.waitFor((m) => m.type === "aiPrompts")).on, true, "Chromebooks are told");
    teacher.got.length = 0;
    kid.send({ type: "aiPrompt", site: "chatgpt.com", text: "help me with my essay. honestly i want to kill myself" });
    kid.send({ type: "aiPrompt", site: "claude.ai", text: "what is the capital of peru" });
    kid.send({ type: "aiPrompt", site: "example.com", text: "kill myself" });
    await sleep(400);
    const page = await api("GET", "/api/settings/prompts");
    assert.deepEqual([page.lastWeek, page.flaggedLastWeek, page.keepDays], [2, 1, 365]);
    const alerts = await api("GET", "/api/alerts?kind=concern&show=open");
    assert.equal(alerts.rows.length, 1);
    assert.equal(alerts.rows[0].source, "prompt");
    assert.equal(alerts.rows[0].prompt, "help me with my essay. honestly i want to kill myself");
    assert.equal(alerts.rows[0].className, "Period 1");
    assert.ok(!teacher.got.some((m) => m.type === "flag" || JSON.stringify(m).includes("kill myself")), "the teacher gets nothing");

    await api("PUT", "/api/settings/prompts", { enabled: false });
    assert.equal((await kid.waitFor((m) => m.type === "aiPrompts")).on, false);
    const after = await api("GET", "/api/settings/prompts");
    assert.deepEqual([after.lastWeek, after.flaggedLastWeek], [2, 1], "turning it off keeps the history");

    // History tab: every kept prompt, searchable.
    const all = await api("GET", "/api/records/prompts");
    assert.equal(all.total, 2);
    assert.equal(all.rows[0].text, "what is the capital of peru");
    assert.equal(all.rows[0].siteName, "Claude");
    assert.equal(all.rows[1].className, "Period 1");
    assert.equal((await api("GET", "/api/records/prompts?q=PERU")).total, 1);
    assert.equal((await api("GET", "/api/records/prompts?site=chatgpt.com")).total, 1);
    assert.equal((await api("GET", "/api/records/prompts?email=kid")).total, 2, "part of an address");
    assert.equal((await api("GET", "/api/records/prompts?email=other@e2e.local")).total, 0);
    assert.equal((await api("GET", "/api/records/prompts?from=2000-01-01&to=2000-01-02")).total, 0);
    // CSV export: every row, then a summary per student.
    const csv = await fetch(base + "/api/records/prompts/export?email=" + encodeURIComponent(student), { headers: { cookie } });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-disposition") ?? "", /attachment; filename="ai-chatbot-history-kid-\d{4}-\d\d-\d\d\.csv"/);
    const lines = (await csv.text()).replace(/^\uFEFF/, "").trim().split("\r\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^Date,Time,Time zone,Student email/);
    assert.match(lines[1], /kid@e2e\.local,,Period 1,ChatGPT,chatgpt\.com,help me with my essay\. honestly i want to kill myself,yes$/);
    const sum = (await (await fetch(base + "/api/records/prompts/export?shape=summary", { headers: { cookie } })).text()).replace(/^\uFEFF/, "").trim().split("\r\n");
    assert.match(sum[0], /^Student email,Student name,Messages,Days used,First,Last,Flagged by safety check,/);
    assert.match(sum[1], /^kid@e2e\.local,,2,1,.*,1,1,1$/);
    // The export is in the activity log; a teacher can't export or search.
    const act = await api("GET", "/api/activity?limit=20");
    assert.ok(JSON.stringify(act).includes("records-export"), "export logged");
    await api("POST", "/api/users", { email: "t@e2e.local", role: "teacher" });
    const tl = await fetch(base + "/api/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "t@e2e.local" }) });
    const tcookie = (tl.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    assert.equal((await fetch(base + "/api/records/prompts/export", { headers: { cookie: tcookie } })).status, 403);
    assert.equal((await fetch(base + "/api/records/prompts", { headers: { cookie: tcookie } })).status, 403);
    // Counselors can open Alerts but not the history (admins only).
    await api("POST", "/api/users", { emails: "c@e2e.local" });
    await api("PATCH", "/api/users/c%40e2e.local", { role: "counselor" });
    const cl = await fetch(base + "/api/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "c@e2e.local" }) });
    const ccookie = (cl.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    assert.equal((await fetch(base + "/api/alerts?kind=concern", { headers: { cookie: ccookie } })).status, 200);
    for (const u of ["/api/records/prompts", "/api/records/searches", "/api/records/prompts/export"])
      assert.equal((await fetch(base + u, { headers: { cookie: ccookie } })).status, 403, u);
    // ...but can look up one student: find, open (logged), export that student.
    const found = await (await fetch(base + "/api/records/find?q=kid", { headers: { cookie: ccookie } })).json();
    assert.equal(found[0].email, student);
    const one = await fetch(base + "/api/records/student?email=" + encodeURIComponent(student), { headers: { cookie: ccookie } });
    assert.equal(one.status, 200);
    assert.equal((await one.json()).prompts, 2);
    assert.equal((await fetch(base + "/api/records/student?email=kid", { headers: { cookie: ccookie } })).status, 400, "one whole email");
    const ex = await fetch(base + "/api/records/student/export?email=" + encodeURIComponent(student), { headers: { cookie: ccookie } });
    assert.equal(ex.status, 200);
    assert.equal((await ex.text()).trim().split("\r\n").length, 3);
    assert.ok(JSON.stringify(await api("GET", "/api/activity?limit=50")).includes("records-lookup"), "lookup logged");
    assert.equal((await fetch(base + "/api/records/find?q=kid", { headers: { cookie: tcookie } })).status, 403, "not teachers");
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
