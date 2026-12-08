#!/usr/bin/env node
// Load test for the Classroom Manager server: pretends to be many Chromebooks and many teachers.
// (Not part of npm test. It speaks the same WebSocket messages as extension/background.js and server/public/app.js,
// so if those messages change, this file may need the same change.)
//
// It starts its OWN throwaway server (temporary database, random port), so it never touches a real school server.
// Simulated Chromebooks connect exactly like the extension does and send screen frames while a simulated teacher
// "watches" their class. The teachers count what arrives and how late it is. The test reports, per step:
//   - frames per second sent and delivered (delivery below ~100% means the server fell behind)
//   - end-to-end delay (Chromebook sends -> teacher receives): median and 95th percentile
//   - server CPU (percent of ONE core; the server is single-threaded, so 100 means saturated) and memory
//   - network traffic in and out
//
//   node tools/loadtest.mjs                         default sweep: 50, 100, 200, 400 Chromebooks
//   node tools/loadtest.mjs --students 300          one step with 300 Chromebooks
//   node tools/loadtest.mjs --students 100,500,1000 --seconds 40
//   node tools/loadtest.mjs --students 200 --thumb-ms 1000 --thumb-kb 8   try a faster/bigger thumbnail rate
//
// Options (defaults in brackets):
//   --students  list of Chromebook counts, one step each         [50,100,200,400]
//   --class-size    Chromebooks per class (one teacher per class) [25]
//   --seconds       measuring time per step                       [30]
//   --warmup        seconds ignored at the start of each step     [5]
//   --thumb-ms      time between frames in "thumb" mode           [3000]   (what the extension does today)
//   --thumb-kb      size of a thumbnail frame, KB                 [4]  (measured on real Chromebooks: 2-4)
//   --full-ms       time between frames of the one zoomed student [1000]
//   --full-kb       size of a zoomed frame, KB                    [65] (measured: about 63)
//   --zoom          teachers who zoom in on one student each (0 or 1 per class)  [1]
//   --workers       load generator processes                      [auto]
//   --json          print the results as JSON too
//
// Frame sizes are estimates for a 1280/320 px JPEG. To use your own numbers, look at a real frame
// (Network tab of the teacher page, WS frames) and pass --thumb-kb / --full-kb.
import { spawn, fork } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "../server");
const require = createRequire(path.join(serverDir, "package.json"));
const WebSocket = require("ws");

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name) => argv.includes("--" + name);

// ---------------------------------------------------------------- worker: owns some classes (students + teachers)
if (process.argv[2] === "--worker") {
  const cfg = JSON.parse(process.argv[3]);
  const stats = { sent: 0, sentBytes: 0, recv: 0, recvBytes: 0, lat: [], open: 0, failed: 0 };
  const pad = (kb) => randomBytes(Math.floor((kb * 1024 * 3) / 4)).toString("base64"); // random = as incompressible as JPEG
  const thumbPad = pad(cfg.thumbKb);
  const fullPad = pad(cfg.fullKb);
  const tabs = JSON.stringify(
    Array.from({ length: 6 }, (_, i) => ({ id: i + 1, url: "https://example.org/some/page/" + i, title: "Example page " + i, active: i === 0 })),
  );
  const sockets = [];

  for (const cls of cfg.classes) {
    // Teacher for this class
    const tws = new WebSocket(cfg.wsBase + "/ws/teacher", { headers: { Cookie: cfg.cookie, Origin: cfg.origin } });
    sockets.push(tws);
    tws.on("open", () => {
      stats.open++;
      tws.send(JSON.stringify({ type: "watch", classId: cls.id }));
      if (cfg.zoom && cls.students.length) setTimeout(() => tws.send(JSON.stringify({ type: "focus", email: cls.students[0] })), 1500);
    });
    tws.on("error", () => stats.failed++);
    tws.on("message", (data) => {
      const s = data.toString();
      if (!s.startsWith('{"type":"frame"')) return;
      stats.recv++;
      stats.recvBytes += s.length;
      const i = s.indexOf("t0=");
      if (i >= 0 && stats.lat.length < 4000) stats.lat.push(Date.now() - Number(s.slice(i + 3, i + 16)));
    });

    // Chromebooks in this class
    for (const email of cls.students) {
      const q = new URLSearchParams({ deviceId: "lt-" + email, email, group: "", proto: "1", ext: "0.11.0" });
      const ws = new WebSocket(cfg.wsBase + "/ws/student?" + q, ["classroom", cfg.key]);
      sockets.push(ws);
      let mode = "off";
      let timer = null;
      const frame = () => {
        if (ws.readyState !== 1 || mode === "off") return;
        const body = mode === "full" ? fullPad : thumbPad;
        const msg = `{"type":"frame","image":"data:image/jpeg;base64,${body}","url":"https://example.org/","title":"t0=${Date.now()}","tabs":${tabs}}`;
        ws.send(msg);
        stats.sent++;
        stats.sentBytes += msg.length;
        timer = setTimeout(frame, mode === "full" ? cfg.fullMs : cfg.thumbMs);
      };
      ws.on("open", () => stats.open++);
      ws.on("error", () => stats.failed++);
      ws.on("message", (data) => {
        let m;
        try { m = JSON.parse(data.toString()); } catch { return; }
        if (m.type !== "monitor") return;
        clearTimeout(timer);
        mode = m.mode;
        if (mode !== "off") timer = setTimeout(frame, Math.random() * (mode === "full" ? cfg.fullMs : cfg.thumbMs));
      });
    }
  }
  setInterval(() => {
    process.send({ ...stats });
    stats.sent = stats.sentBytes = stats.recv = stats.recvBytes = 0;
    stats.lat = [];
  }, 1000);
  process.on("message", (m) => { if (m === "stop") { for (const s of sockets) s.terminate(); process.exit(0); } });
  process.on("disconnect", () => process.exit(0));
} else {
  // -------------------------------------------------------------- parent
  await main();
}

async function main() {
  const steps = String(opt("students", "50,100,200,400")).split(",").map(Number).filter((n) => n > 0);
  const classSize = Number(opt("class-size", 25));
  const seconds = Number(opt("seconds", 30));
  const warmup = Number(opt("warmup", 5));
  const cfgBase = {
    thumbMs: Number(opt("thumb-ms", 3000)),
    thumbKb: Number(opt("thumb-kb", 4)),
    fullMs: Number(opt("full-ms", 1000)),
    fullKb: Number(opt("full-kb", 65)),
    zoom: Number(opt("zoom", 1)) > 0,
  };
  const workers = Number(opt("workers", Math.max(1, Math.min(6, Math.floor(cpus().length / 2) - 1))));

  console.log(`Machine: ${cpus().length} x ${cpus()[0]?.model.trim()}, Node ${process.version}`);
  console.log(`Per step: ${seconds}s measured (+${warmup}s warm-up); classes of ${classSize}, one teacher each; ` +
    `thumbnails ${cfgBase.thumbKb} KB every ${cfgBase.thumbMs} ms` +
    (cfgBase.zoom ? `, one zoomed student per class ${cfgBase.fullKb} KB every ${cfgBase.fullMs} ms` : "") + "\n");

  const results = [];
  for (const n of steps) results.push(await runStep(n, classSize, seconds, warmup, workers, cfgBase));

  console.log("\n  Chromebooks | frames/s sent | delivered | delay p50 / p95 | server CPU avg / max | memory | in / out Mbit/s");
  console.log("  ------------+---------------+-----------+-----------------+----------------------+--------+----------------");
  for (const r of results) {
    console.log(
      `  ${String(r.students).padStart(11)} | ${r.sentPerSec.toFixed(1).padStart(13)} | ${(r.delivered * 100).toFixed(1).padStart(8)}% | ` +
      `${(r.p50 + " / " + r.p95 + " ms").padStart(15)} | ${(r.cpuAvg.toFixed(0) + "% / " + r.cpuMax.toFixed(0) + "%").padStart(20)} | ` +
      `${(r.rssMb.toFixed(0) + " MB").padStart(6)} | ${r.inMbit.toFixed(1)} / ${r.outMbit.toFixed(1)}`,
    );
  }
  console.log("\nHow to read it: 'delivered' under ~99% or a rising p95 delay means the server (or the generator) could not keep up;");
  console.log("server CPU is percent of one core (the server uses one core). See docs/SIZING.md.");
  if (flag("json")) console.log(JSON.stringify(results, null, 2));
}

async function runStep(students, classSize, seconds, warmup, workers, cfgBase) {
  const dir = mkdtempSync(path.join(tmpdir(), "classroom-load-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const key = randomBytes(12).toString("hex");
  const admin = "admin@loadtest.local";
  const server = spawn(path.join(serverDir, "node_modules/.bin/tsx"), ["src/index.ts"], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, DEV_LOGIN: "true", ADMIN_EMAILS: admin, STUDENT_KEY: key,
      COOKIE_SECURE: "false", ALLOWED_DOMAIN: "", GOOGLE_CLIENT_ID: "", LOG_LEVEL: "silent" },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const base = `http://127.0.0.1:${port}`;
  const kill = () => { try { server.kill("SIGKILL"); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + "/health")).ok) break; } catch {}
      if (i > 100) throw new Error("test server did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
    const login = await fetch(base + "/api/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: admin }) });
    if (!login.ok) throw new Error("dev login failed: " + login.status + " " + (await login.text()));
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const classes = [];
    for (let c = 0; c * classSize < students; c++) {
      const emails = Array.from({ length: Math.min(classSize, students - c * classSize) }, (_, i) => `s${c * classSize + i}@loadtest.local`);
      const r = await fetch(base + "/api/classes", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ name: "Load " + c, students: emails.join("\n") }) });
      if (!r.ok) throw new Error("class create failed: " + r.status + " " + (await r.text()));
      classes.push({ id: (await r.json()).id, students: emails });
    }

    const kids = [];
    const stats = [];
    const lastOpen = {}, lastFailed = {};
    let allUpAt = 0;
    const startedAt = Date.now();
    for (let w = 0; w < workers; w++) {
      const mine = classes.filter((_, i) => i % workers === w);
      if (!mine.length) continue;
      const child = fork(fileURLToPath(import.meta.url), ["--worker", JSON.stringify({ ...cfgBase, wsBase: `ws://127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie, key, classes: mine })], { stdio: "inherit" });
      child.on("message", (m) => {
        stats.push({ t: Date.now(), w, ...m }); lastOpen[w] = m.open; lastFailed[w] = m.failed;
        if (!allUpAt && Object.values(lastOpen).length === kids.length && Object.values(lastOpen).reduce((a, b) => a + b, 0) - classes.length >= students) allUpAt = Date.now();
      });
      kids.push(child);
    }

    const ticks = Number(process.env.CLK_TCK || 100);
    const cpuNow = () => {
      try {
        const f = readFileSync(`/proc/${server.pid}/stat`, "utf8").split(") ")[1].split(" ");
        const rss = Number(readFileSync(`/proc/${server.pid}/statm`, "utf8").split(" ")[1]) * 4096;
        return { cpu: (Number(f[11]) + Number(f[12])) / ticks, rss };
      } catch { return null; }
    };
    // `tsx` starts the real server as a child; find it so we measure the right process.
    const realPid = () => {
      try {
        const kidsOf = readFileSync(`/proc/${server.pid}/task/${server.pid}/children`, "utf8").trim().split(" ").filter(Boolean);
        return kidsOf.length ? Number(kidsOf[kidsOf.length - 1]) : server.pid;
      } catch { return server.pid; }
    };
    const pid = realPid();
    const sample = () => {
      try {
        const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
        const rss = Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096;
        return { cpu: (Number(f[11]) + Number(f[12])) / ticks, rss };
      } catch { return null; }
    };
    void cpuNow;

    process.stdout.write(`${String(students).padStart(5)} Chromebooks in ${classes.length} classes: connecting... `);
    const samples = [];
    const t0 = Date.now();
    let prev = sample();
    let prevT = Date.now();
    await new Promise((resolve) => {
      const iv = setInterval(() => {
        const cur = sample();
        const now = Date.now();
        if (cur && prev) samples.push({ t: now, cpu: ((cur.cpu - prev.cpu) / ((now - prevT) / 1000)) * 100, rss: cur.rss });
        prev = cur; prevT = now;
        if (now - t0 > (warmup + seconds) * 1000) { clearInterval(iv); resolve(); }
      }, 1000);
    });
    const from = t0 + warmup * 1000;
    const win = stats.filter((s) => s.t >= from);
    const secs = seconds;
    const sum = (k) => win.reduce((a, s) => a + s[k], 0);
    const lat = win.flatMap((s) => s.lat).sort((a, b) => a - b);
    const pct = (p) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] : -1);
    const cs = samples.filter((s) => s.t >= from);
    // How many of the sent frames could reach a teacher: every frame goes to exactly one teacher (its class's).
    const sent = sum("sent");
    const out = {
      students, classes: classes.length,
      sentPerSec: sent / secs,
      delivered: sent ? Math.min(1, sum("recv") / sent) : 0,
      p50: pct(0.5), p95: pct(0.95),
      cpuAvg: cs.length ? cs.reduce((a, s) => a + s.cpu, 0) / cs.length : 0,
      cpuMax: cs.length ? Math.max(...cs.map((s) => s.cpu)) : 0,
      rssMb: cs.length ? Math.max(...cs.map((s) => s.rss)) / 1048576 : 0,
      inMbit: (sum("sentBytes") * 8) / 1e6 / secs,
      outMbit: (sum("recvBytes") * 8) / 1e6 / secs,
      connectSec: allUpAt ? (allUpAt - startedAt) / 1000 : -1,
      connected: Object.values(lastOpen).reduce((a, b) => a + b, 0) - classes.length,
      connectFailures: Object.values(lastFailed).reduce((a, b) => a + b, 0),
    };
    console.log(`done (${out.sentPerSec.toFixed(0)} frames/s, ${(out.delivered * 100).toFixed(0)}% delivered, ${out.connected}/${students} connected in ${out.connectSec < 0 ? "never" : out.connectSec.toFixed(0) + "s"}${out.connectFailures ? ", " + out.connectFailures + " errors" : ""})`);
    for (const k of kids) k.send("stop");
    return out;
  } finally {
    kill();
  }
}
