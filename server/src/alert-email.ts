// alert-email.ts: emails counselors and admins when a new alert shows up on the Alerts page (counselor.ts).
//
// Sending: one sender account (for Google Workspace, a dedicated account such as alerts@school with an app password),
// through SMTP (smtp.gmail.com, port 465, TLS). An admin sets it in Settings -> Safety alerts -> Alert emails. The
// password is stored in the settings table (email.password) and is never sent back to the page. Environment variables
// SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASSWORD win over the saved values.
//
// What the email says: only how serious each alert is ("High" or "Alert"), when it happened and a link to the Alerts
// page. No student name, email, search, site or word list, because email gets forwarded and read on phones.
//
// Who gets what: each counselor or admin opts in on the Alerts page ("Email settings"), table alert_email_prefs
// (migration 23): every alert or only High ones; right away, at most every 15 minutes, or once a day; quiet hours.
//
// How: tick() runs every minute (index.ts). It reads alerts newer than its cursors (settings email.cursor.concern =
// concerning_log.id, email.cursor.blocked = filter_events.id), so every alert source is covered: word lists (searches
// and titles), the AI check of searches, AI chatbot prompts (all in concerning_log) and flagged blocked sites
// (flagBlocked in counselor.ts). Each new alert goes in alert_email_queue for each person who wants it, then each
// person whose timing allows it gets one email for everything waiting. Alerts marked handled before the email goes
// out are left out. A failed send is retried after 5 minutes; the error shows on the Settings page.
// On the first run the cursors start at the newest alert, so turning this on never emails old alerts.
//
// Debugging: nothing arrives? Settings -> Alert emails lists each person's last email and last error. "Invalid
// login" (535) means the app password is wrong or 2-Step Verification is off on the sender account.
import nodemailer from "nodemailer";
import { db } from "./db.js";
import { getConfig, getSetting, setSetting, deleteSetting } from "./config.js";
import { allConcerningWords } from "./concerning.js";
import { aiSettings } from "./ai-check.js";
import { flagBlocked, sensitiveListIds } from "./counselor.js";

// ---------- severity ----------
/** Which alert categories count as "High": self-harm, violence or threats, abuse or danger, minors. */
const HIGH = /self.?harm|suicid|violen|threat|abuse|danger|minors|weapon|shoot|bomb/i;
export const isHigh = (category: string) => HIGH.test(category ?? "");
export const HIGH_TEXT = "self-harm, violence or threats, abuse or danger, and sexual content involving minors";

// ---------- the sender (admin settings) ----------
export interface SenderSettings { from: string; fromName: string; timeZone: string }
const serverZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const validZone = (z: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; } };
const cleanAddr = (s: unknown) => String(s ?? "").trim().toLowerCase().slice(0, 200);
const okAddr = (s: string) => /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(s);

const envUser = () => process.env.SMTP_USER || "";
const envPass = () => process.env.SMTP_PASSWORD || "";
const password = () => (envPass() || getSetting("email.password") || "").replace(/\s+/g, "");

export function senderSettings(): SenderSettings {
  let zone = getSetting("email.timeZone") || "";
  if (!validZone(zone)) { try { zone = aiSettings().timeZone; } catch { zone = ""; } }
  if (!validZone(zone)) zone = serverZone();
  return {
    from: envUser() || getSetting("email.from") || "",
    fromName: getSetting("email.fromName") || "Classroom Manager alerts",
    timeZone: zone,
  };
}
const host = () => getConfig("SMTP_HOST", "smtp.gmail.com");
const port = () => Number(getConfig("SMTP_PORT", "465")) || 465;

/** True when an address and a password are set, so emails can go out. */
export const senderReady = () => okAddr(senderSettings().from) && !!password();

/** For the Settings page: never the password, only whether one is set. */
export function senderForPage() {
  const s = senderSettings();
  const p = password();
  return {
    ...s, host: host(), port: port(), passwordSet: !!p, passwordFromEnv: !!envPass(), fromFromEnv: !!envUser(),
    ready: senderReady(), highText: HIGH_TEXT, recipients: recipientsForPage(),
  };
}

/** Saves only the fields given. password: a new one; clearPassword: remove it. Throws on a bad address. */
export function saveSender(b: any) {
  if (b.from !== undefined) {
    const a = cleanAddr(b.from);
    if (a && !okAddr(a)) throw new Error("That isn't an email address.");
    setSetting("email.from", a);
  }
  if (b.fromName !== undefined) setSetting("email.fromName", String(b.fromName ?? "").replace(/[\r\n"<>]+/g, " ").trim().slice(0, 60));
  if (b.timeZone !== undefined) {
    if (b.timeZone && !validZone(String(b.timeZone))) throw new Error("Unknown time zone.");
    setSetting("email.timeZone", String(b.timeZone ?? ""));
  }
  if (b.clearPassword === true) deleteSetting("email.password");
  else if (typeof b.password === "string" && b.password.trim()) setSetting("email.password", b.password.replace(/\s+/g, "").slice(0, 200));
  return senderForPage();
}

export interface Mail { to: string; subject: string; text: string; html: string }
export type SendFn = (m: Mail) => Promise<void>;

/** The real sender: SMTP with the saved account. Tests swap it with setSendFn. */
let sendFn: SendFn = async (m) => {
  const s = senderSettings();
  if (!senderReady()) throw new Error("The sender account isn't set up yet.");
  const t = nodemailer.createTransport({
    host: host(), port: port(), secure: port() === 465, requireTLS: port() === 587,
    auth: { user: s.from, pass: password() }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  });
  try {
    await t.sendMail({ from: { name: s.fromName, address: s.from }, to: m.to, subject: m.subject, text: m.text, html: m.html });
  } finally {
    t.close();
  }
};
export const setSendFn = (f: SendFn) => { sendFn = f; };

/** A short, readable reason for a failed send. */
export function explainError(e: unknown): string {
  const err = e as { message?: string; responseCode?: number; code?: string };
  const msg = String(err?.message ?? e).replace(/\s+/g, " ").slice(0, 300);
  if (err?.responseCode === 535 || /535|invalid login|username and password not accepted/i.test(msg))
    return "The sender address or app password was not accepted (check the app password, and that 2-Step Verification is on for that account).";
  if (err?.code === "ETIMEDOUT" || err?.code === "ECONNREFUSED" || err?.code === "ENOTFOUND" || /timeout/i.test(msg))
    return `Couldn't reach ${host()}:${port()} (${err?.code || "timeout"}).`;
  return msg;
}

// ---------- the email text ----------
const publicUrl = () => (getConfig("PUBLIC_URL") || "").replace(/\/+$/, "");
export const alertsLink = () => (publicUrl() ? `${publicUrl()}/#alerts` : "");
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function fmtTime(at: number, zone: string, withDay: boolean) {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", ...(withDay ? { weekday: "short", month: "short", day: "numeric" } : {}) }).format(at);
}

export interface QueuedAlert { at: number; high: boolean }

/** Builds the email for a list of alerts (oldest first). Nothing about the student goes in it. */
export function buildMail(to: string, alerts: QueuedAlert[], zone: string, now = Date.now()): Mail {
  const n = alerts.length;
  const highs = alerts.filter((a) => a.high).length;
  const sev = (a: QueuedAlert) => (a.high ? "High" : "Alert");
  const subject = n === 1 ? `New safety alert (${sev(alerts[0])})` : `${n} new safety alerts${highs ? ` (${highs} High)` : ""}`;
  const multiDay = alerts.some((a) => fmtTime(a.at, zone, true).split(",").slice(0, 2).join() !== fmtTime(now, zone, true).split(",").slice(0, 2).join());
  const shown = alerts.slice(-20).reverse();
  const lines = shown.map((a) => `${sev(a)} at ${fmtTime(a.at, zone, multiDay)}`);
  if (n > shown.length) lines.push(`and ${n - shown.length} more`);
  const link = alertsLink();
  const intro = n === 1 ? "There is a new alert on the Alerts page." : `There are ${n} new alerts on the Alerts page.`;
  const foot = "Student details are only on the Alerts page, after you sign in. To change or stop these emails, open the Alerts page and choose Email settings.";
  const text = [intro, "", ...lines, "", link ? `Open Alerts: ${link}` : "Open the Alerts page in Classroom Manager.", "", foot].join("\n");
  const html = `<div style="font-family:system-ui,Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">
<p>${esc(intro)}</p>
<ul style="padding-left:1.2em">${lines.map((l) => `<li>${l.startsWith("High") ? `<b style="color:#b00020">High</b>${esc(l.slice(4))}` : esc(l)}</li>`).join("")}</ul>
${link ? `<p><a href="${esc(link)}" style="display:inline-block;background:#1a56db;color:#fff;padding:.5em 1em;border-radius:6px;text-decoration:none">Open Alerts</a></p>` : "<p>Open the Alerts page in Classroom Manager.</p>"}
<p style="color:#666;font-size:13px">${esc(foot)}</p></div>`;
  return { to, subject, text, html };
}

/** Sends a test email to one address. Throws a readable error. */
export async function sendTest(to: string) {
  const addr = cleanAddr(to);
  if (!okAddr(addr)) throw new Error("That isn't an email address.");
  if (!senderReady()) throw new Error("Save the sender address and app password first.");
  const link = alertsLink();
  try {
    await sendFn({
      to: addr,
      subject: "Test: Classroom Manager alert emails",
      text: `This is a test. Alert emails from Classroom Manager are working.\n\n${link ? `Alerts page: ${link}\n` : ""}`,
      html: `<p>This is a test. Alert emails from Classroom Manager are working.</p>${link ? `<p><a href="${esc(link)}">Open Alerts</a></p>` : ""}`,
    });
  } catch (e) {
    throw new Error(explainError(e));
  }
}

// ---------- each person's choice (Alerts page) ----------
export interface Prefs { enabled: boolean; which: "all" | "high"; timing: "now" | "15m" | "daily"; dailyAt: string; quietOn: boolean; quietStart: string; quietEnd: string }
const DEFAULT_PREFS: Prefs = { enabled: false, which: "all", timing: "now", dailyAt: "07:00", quietOn: false, quietStart: "20:00", quietEnd: "07:00" };
const hm = (s: unknown, d: string) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s ?? "")) ? String(s) : d);

/** The address a person's emails go to: their Google address when they have one, else their account email. */
export function addressOf(email: string): string {
  const u = db.prepare("SELECT email, google_email FROM users WHERE email = ?").get(email) as { email: string; google_email: string | null } | undefined;
  return u ? (u.google_email || u.email) : email;
}

export function getPrefs(email: string): Prefs & { lastSent: number; lastError: string } {
  const r = db.prepare("SELECT * FROM alert_email_prefs WHERE email = ?").get(email) as any;
  if (!r) return { ...DEFAULT_PREFS, lastSent: 0, lastError: "" };
  return {
    enabled: r.enabled === 1, which: r.which, timing: r.timing, dailyAt: r.daily_at, quietOn: r.quiet_on === 1,
    quietStart: r.quiet_start, quietEnd: r.quiet_end, lastSent: r.last_sent, lastError: r.last_error,
  };
}

export function prefsForPage(email: string) {
  return { ...getPrefs(email), address: addressOf(email), senderReady: senderReady(), timeZone: senderSettings().timeZone, highText: HIGH_TEXT };
}

export function savePrefs(email: string, b: any) {
  const cur = getPrefs(email);
  const p: Prefs = {
    enabled: b.enabled === undefined ? cur.enabled : b.enabled === true,
    which: b.which === "high" ? "high" : b.which === "all" ? "all" : cur.which,
    timing: ["now", "15m", "daily"].includes(b.timing) ? b.timing : cur.timing,
    dailyAt: hm(b.dailyAt, cur.dailyAt),
    quietOn: b.quietOn === undefined ? cur.quietOn : b.quietOn === true,
    quietStart: hm(b.quietStart, cur.quietStart),
    quietEnd: hm(b.quietEnd, cur.quietEnd),
  };
  db.prepare(
    `INSERT INTO alert_email_prefs (email, enabled, which, timing, daily_at, quiet_on, quiet_start, quiet_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET enabled = excluded.enabled, which = excluded.which, timing = excluded.timing, daily_at = excluded.daily_at,
       quiet_on = excluded.quiet_on, quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, retry_at = 0`,
  ).run(email, p.enabled ? 1 : 0, p.which, p.timing, p.dailyAt, p.quietOn ? 1 : 0, p.quietStart, p.quietEnd);
  // Turning emails off, or switching to High only, drops what was waiting and no longer applies.
  if (!p.enabled) db.prepare("DELETE FROM alert_email_queue WHERE user_email = ?").run(email);
  else if (p.which === "high") db.prepare("DELETE FROM alert_email_queue WHERE user_email = ? AND high = 0").run(email);
  return prefsForPage(email);
}

/** Who has emails on (for the admin's Settings page). */
function recipientsForPage() {
  return (db.prepare(
    `SELECT p.email, u.name, u.role, p.which, p.timing, p.daily_at AS dailyAt, p.quiet_on AS quietOn, p.last_sent AS lastSent, p.last_error AS lastError,
            (SELECT COUNT(*) FROM alert_email_queue q WHERE q.user_email = p.email) AS waiting
     FROM alert_email_prefs p JOIN users u ON u.email = p.email WHERE p.enabled = 1 AND u.role IN ('admin', 'counselor') ORDER BY p.email`,
  ).all() as any[]).map((r) => ({ ...r, quietOn: r.quietOn === 1, waiting: Number(r.waiting), address: addressOf(r.email) }));
}

// ---------- time helpers (in the school's time zone) ----------
function local(at: number, zone: string): { date: string; hm: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
export function inQuiet(p: Pick<Prefs, "quietOn" | "quietStart" | "quietEnd">, at: number, zone: string): boolean {
  if (!p.quietOn || p.quietStart === p.quietEnd) return false;
  const t = local(at, zone).hm;
  return p.quietStart < p.quietEnd ? t >= p.quietStart && t < p.quietEnd : t >= p.quietStart || t < p.quietEnd;
}
/** Whether this person's timing lets an email go out now. */
export function dueNow(p: Prefs, lastSent: number, now: number, zone: string): boolean {
  if (inQuiet(p, now, zone)) return false;
  if (p.timing === "now") return true;
  if (p.timing === "15m") return now - lastSent >= 15 * 60_000;
  const n = local(now, zone);
  if (n.hm < p.dailyAt) return false;
  const l = local(lastSent, zone);
  return !(lastSent && l.date === n.date && l.hm >= p.dailyAt);
}

// ---------- the minute tick ----------
interface NewAlert { kind: "concern" | "blocked"; id: number; at: number; high: boolean }
const BLOCKED_PER_TICK = 5000;

/** New alerts since the cursors, and moves the cursors. On the very first run it only sets the cursors. */
export function collectNew(): NewAlert[] {
  const out: NewAlert[] = [];
  const cc = getSetting("email.cursor.concern");
  const maxC = Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM concerning_log").get() as { m: number }).m);
  if (cc === undefined) setSetting("email.cursor.concern", String(maxC));
  else {
    const rows = db.prepare("SELECT id, at, category FROM concerning_log WHERE id > ? ORDER BY id LIMIT 2000").all(Number(cc)) as { id: number; at: number; category: string }[];
    for (const r of rows) out.push({ kind: "concern", id: r.id, at: r.at, high: isHigh(r.category) });
    if (rows.length) setSetting("email.cursor.concern", String(rows[rows.length - 1].id));
  }
  const cb = getSetting("email.cursor.blocked");
  if (cb === undefined) {
    const maxB = Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM filter_events").get() as { m: number }).m);
    setSetting("email.cursor.blocked", String(maxB));
  } else {
    const rows = db.prepare("SELECT id, at, host, url FROM filter_events WHERE id > ? AND kind = 'blocked' ORDER BY id LIMIT ?").all(Number(cb), BLOCKED_PER_TICK) as { id: number; at: number; host: string; url: string }[];
    if (rows.length) {
      const lists = sensitiveListIds();
      const words = allConcerningWords();
      const cache = new Map();
      for (const r of rows) {
        const f = flagBlocked(r.host, r.url, lists, words, cache);
        if (f) out.push({ kind: "blocked", id: r.id, at: r.at, high: isHigh(f.category) });
      }
      setSetting("email.cursor.blocked", String(rows[rows.length - 1].id));
    }
  }
  return out;
}

let running = false;
/** One pass: queue new alerts, then send what is due. Returns how many emails went out. */
export async function tick(now = Date.now()): Promise<{ queued: number; sent: number; failed: number }> {
  if (running) return { queued: 0, sent: 0, failed: 0 };
  running = true;
  try {
    const fresh = collectNew();
    const people = db.prepare(
      `SELECT p.email FROM alert_email_prefs p JOIN users u ON u.email = p.email WHERE p.enabled = 1 AND u.role IN ('admin', 'counselor')`,
    ).all() as { email: string }[];
    let queued = 0;
    if (fresh.length && people.length) {
      const ins = db.prepare("INSERT INTO alert_email_queue (user_email, at, kind, ref_id, high) VALUES (?, ?, ?, ?, ?)");
      for (const { email } of people) {
        const p = getPrefs(email);
        for (const a of fresh) if (p.which === "all" || a.high) { ins.run(email, a.at, a.kind, a.id, a.high ? 1 : 0); queued++; }
      }
    }
    // Drop what can't go out: a person who no longer wants emails or lost the role, alerts older than 3 days, and
    // alerts someone already marked handled.
    db.exec(`DELETE FROM alert_email_queue WHERE user_email NOT IN
               (SELECT p.email FROM alert_email_prefs p JOIN users u ON u.email = p.email WHERE p.enabled = 1 AND u.role IN ('admin', 'counselor'))`);
    db.prepare("DELETE FROM alert_email_queue WHERE at < ?").run(now - 3 * 86_400_000);
    db.exec("DELETE FROM alert_email_queue WHERE EXISTS (SELECT 1 FROM alert_reviews r WHERE r.kind = alert_email_queue.kind AND r.ref_id = alert_email_queue.ref_id)");

    let sent = 0, failed = 0;
    if (!senderReady()) return { queued, sent, failed };
    const zone = senderSettings().timeZone;
    const waiting = db.prepare("SELECT DISTINCT user_email AS email FROM alert_email_queue").all() as { email: string }[];
    for (const { email } of waiting) {
      const row = db.prepare("SELECT last_sent, retry_at FROM alert_email_prefs WHERE email = ?").get(email) as { last_sent: number; retry_at: number };
      if (row.retry_at > now) continue;
      const p = getPrefs(email);
      if (!dueNow(p, row.last_sent, now, zone)) continue;
      const items = db.prepare("SELECT id, at, high FROM alert_email_queue WHERE user_email = ? ORDER BY at, id").all(email) as { id: number; at: number; high: number }[];
      if (!items.length) continue;
      try {
        await sendFn(buildMail(addressOf(email), items.map((i) => ({ at: i.at, high: i.high === 1 })), zone, now));
        const maxId = items[items.length - 1].id;
        db.prepare("DELETE FROM alert_email_queue WHERE user_email = ? AND id <= ?").run(email, maxId);
        db.prepare("UPDATE alert_email_prefs SET last_sent = ?, last_error = '', retry_at = 0 WHERE email = ?").run(now, email);
        sent++;
      } catch (e) {
        db.prepare("UPDATE alert_email_prefs SET last_error = ?, retry_at = ? WHERE email = ?").run(`${new Date(now).toISOString()}: ${explainError(e)}`.slice(0, 400), now + 5 * 60_000, email);
        failed++;
      }
    }
    return { queued, sent, failed };
  } finally {
    running = false;
  }
}

/** Starts the minute tick (index.ts). */
export function startAlertEmails(log: (msg: string) => void = () => {}) {
  setInterval(() => {
    tick().then((r) => { if (r.sent || r.failed) log(`alert emails: ${r.sent} sent, ${r.failed} failed`); }).catch((e) => log(`alert emails: ${(e as Error).message}`));
  }, 60_000).unref();
}
