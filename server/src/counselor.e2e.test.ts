// End-to-end test of the counselor role (auth.ts requireCounselor / requireUser, routes.ts /api/alerts*): a counselor
// reaches the Alerts page and nothing else; a teacher can't reach it. Starts its OWN throwaway server, like
// watchonly.e2e.test.ts.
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

test("counselor: sees alerts, can mark them handled, and reaches nothing else", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "counselor-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const admin = "admin@e2e.local", couns = "couns@e2e.local", teacher = "smith@e2e.local";
  const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, DB_PATH: path.join(dir, "classroom.db"), MESSAGE_ARCHIVE_DIR: path.join(dir, "arch"),
      DEV_LOGIN: "true", ADMIN_EMAILS: admin, STUDENT_KEY: randomBytes(12).toString("hex"), COOKIE_SECURE: "false", ALLOWED_DOMAIN: "", GOOGLE_CLIENT_ID: "", LOG_LEVEL: "silent" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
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
    const call = (cookie: string, method: string, url: string, body?: object) =>
      fetch(base + url, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const adminCookie = await loginAs(admin);
    assert.ok((await call(adminCookie, "POST", "/api/users", { emails: `${couns}\n${teacher}` })).ok);
    assert.ok((await call(adminCookie, "PATCH", `/api/users/${encodeURIComponent(couns)}`, { role: "counselor" })).ok);
    const users = await (await call(adminCookie, "GET", "/api/users")).json() as any[];
    assert.equal(users.find((u) => u.email === couns).role, "counselor");

    const cc = await loginAs(couns);
    const me = await (await call(cc, "GET", "/api/me")).json() as any;
    assert.equal(me.role, "counselor");
    const alerts = await call(cc, "GET", "/api/alerts?kind=concern&show=open");
    assert.equal(alerts.status, 200);
    assert.deepEqual((await alerts.json() as any).rows, []);
    assert.equal((await call(cc, "GET", "/api/alerts?kind=blocked")).status, 200);
    assert.equal((await call(cc, "GET", "/api/alerts/count")).status, 200);
    assert.equal((await call(cc, "POST", "/api/alerts/concern/12345", { handled: true })).status, 404);
    // Nothing else.
    for (const [m, u] of [["GET", "/api/classes"], ["GET", "/api/rule-sets"], ["GET", "/api/students"], ["GET", "/api/filter"], ["GET", "/api/filter/searches"],
      ["GET", "/api/users"], ["GET", "/api/settings/concerning"], ["GET", "/api/concerning"], ["GET", "/api/activity"], ["GET", "/api/screenshots"], ["POST", "/api/classes"]] as const) {
      const r = await call(cc, m, u, m === "POST" ? { name: "x" } : undefined);
      assert.equal(r.status, 403, `${m} ${u} should be refused, got ${r.status}`);
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/teacher`, { headers: { Cookie: cc, Origin: base } });
    const code = await new Promise<number>((res) => ws.on("close", (c) => res(c)));
    assert.equal(code, 4403, "no live view for a counselor");

    // A teacher can't see alerts; an admin can.
    const tc = await loginAs(teacher);
    assert.equal((await call(tc, "GET", "/api/alerts")).status, 403);
    assert.equal((await call(adminCookie, "GET", "/api/alerts")).status, 200);
  } finally {
    server.kill("SIGKILL");
    await sleep(100);
    rmSync(dir, { recursive: true, force: true });
  }
});
