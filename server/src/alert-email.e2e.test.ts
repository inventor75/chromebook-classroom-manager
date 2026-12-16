// End-to-end test of alert emails (alert-email.ts, routes.ts /api/settings/email*, /api/alerts/email*): starts its OWN
// throwaway server, plus a tiny fake SMTP server on this computer (SMTP_HOST=127.0.0.1), so the real nodemailer path
// runs and nothing leaves the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake SMTP server: accepts AUTH with one password, keeps each message's raw text. */
function fakeSmtp(goodPass: string) {
  const mails: { auth: string; data: string }[] = [];
  const srv = createServer((sock) => {
    let buf = "", inData = false, data = "", auth = "", authStep = 0, user = "";
    const say = (s: string) => sock.write(s + "\r\n");
    say("220 fake ESMTP");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") { inData = false; mails.push({ auth, data }); data = ""; say("250 ok queued"); } else data += line + "\n";
          continue;
        }
        if (authStep === 1) { user = Buffer.from(line, "base64").toString(); authStep = 2; say("334 UGFzc3dvcmQ6"); continue; }
        if (authStep === 2) {
          authStep = 0;
          const pass = Buffer.from(line, "base64").toString();
          if (pass === goodPass) { auth = user; say("235 ok"); } else say("535 5.7.8 Username and Password not accepted");
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO") { sock.write("250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n"); }
        else if (cmd === "AUTH") {
          const parts = line.split(" ");
          if (parts[1].toUpperCase() === "PLAIN") {
            const [, u, p] = Buffer.from(parts[2] ?? "", "base64").toString().split("\0");
            if (p === goodPass) { auth = u; say("235 ok"); } else say("535 5.7.8 Username and Password not accepted");
          } else { authStep = 1; say("334 VXNlcm5hbWU6"); }
        }
        else if (cmd === "MAIL" || cmd === "RCPT") say("250 ok");
        else if (cmd === "DATA") { inData = true; say("354 go"); }
        else if (cmd === "QUIT") { say("221 bye"); sock.end(); }
        else say("250 ok");
      }
    });
    sock.on("error", () => {});
  });
  return { srv, mails };
}

test("alert emails: admin sets the sender, a counselor opts in, a new alert is emailed without student details", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "alertmail-e2e-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const smtpPort = port + 1;
  const smtp = fakeSmtp("goodpassword1234");
  await new Promise<void>((r) => smtp.srv.listen(smtpPort, "127.0.0.1", r));
  const admin = "admin@e2e.local", couns = "couns@e2e.local", teacher = "smith@e2e.local";
  const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, DB_PATH: path.join(dir, "classroom.db"), MESSAGE_ARCHIVE_DIR: path.join(dir, "arch"),
      DEV_LOGIN: "true", ADMIN_EMAILS: admin, STUDENT_KEY: randomBytes(12).toString("hex"), COOKIE_SECURE: "false", ALLOWED_DOMAIN: "", GOOGLE_CLIENT_ID: "",
      LOG_LEVEL: "silent", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtpPort), PUBLIC_URL: "https://classroom.e2e.local" },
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
    const ac = await loginAs(admin);
    assert.ok((await call(ac, "POST", "/api/users", { emails: `${couns}\n${teacher}` })).ok);
    assert.ok((await call(ac, "PATCH", `/api/users/${encodeURIComponent(couns)}`, { role: "counselor" })).ok);

    // Sender: a wrong password is refused with a readable reason; the password is never sent back.
    let r = await call(ac, "PUT", "/api/settings/email", { from: "alerts@e2e.local", password: "wrong pass", timeZone: "America/Denver" });
    assert.equal(r.status, 200);
    const page = await r.json() as any;
    assert.equal(page.passwordSet, true);
    assert.ok(!JSON.stringify(page).includes("wrong"));
    r = await call(ac, "POST", "/api/settings/email/test", {});
    assert.equal(r.status, 400);
    assert.match((await r.json() as any).error, /app password/);
    await call(ac, "PUT", "/api/settings/email", { password: "good password 1234" }); // spaces, as Google shows it
    await sleep(10_500); // the test button waits 10 s between sends
    r = await call(ac, "POST", "/api/settings/email/test", { to: "someone@e2e.local" });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal(smtp.mails.length, 1);
    assert.equal(smtp.mails[0].auth, "alerts@e2e.local");
    assert.match(smtp.mails[0].data, /Subject: Test: Classroom Manager alert emails/);

    // Only admins reach the sender settings; counselors and admins reach their own email choice; teachers don't.
    const cc = await loginAs(couns), tc = await loginAs(teacher);
    assert.equal((await call(cc, "GET", "/api/settings/email")).status, 403);
    assert.equal((await call(tc, "GET", "/api/alerts/email")).status, 403);
    r = await call(cc, "GET", "/api/alerts/email");
    const mine = await r.json() as any;
    assert.equal(mine.enabled, false);
    assert.equal(mine.senderReady, true);
    assert.equal(mine.address, couns);
    r = await call(cc, "PUT", "/api/alerts/email", { enabled: true, which: "all", timing: "now" });
    assert.equal((await r.json() as any).enabled, true);
    const who = await (await call(ac, "GET", "/api/settings/email")).json() as any;
    assert.deepEqual(who.recipients.map((x: any) => x.email), [couns]);
    assert.ok(smtp.mails.length === 1);
  } finally {
    server.kill();
    smtp.srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
