// Tests for devices.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/devices.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("./db.js");
const d = await import("./devices.js");

const now = Date.now();
db.prepare("INSERT INTO users (email, role, created_at) VALUES ('t1', 'teacher', ?), ('t2', 'teacher', ?), ('boss', 'admin', ?)").run(now, now, now);
const mk = (name: string, owner: string, period: string | null = null) =>
  Number(db.prepare("INSERT INTO classes (name, period, owner_email, created_at) VALUES (?, ?, ?, ?)").run(name, period, owner, now).lastInsertRowid);
const room = mk("Room 204", "t1");
const algebra = mk("Algebra", "t1", "2");
const bio = mk("Biology", "t2");
const t1 = { email: "t1", name: null, role: "teacher" as const };
const t2 = { email: "t2", name: null, role: "teacher" as const };
const admin = { email: "boss", name: null, role: "admin" as const };

test("device IDs from the extension are checked", () => {
  assert.equal(d.cleanDeviceId("8a5d2f0c-1111-4a4a-9b9b-123456789abc"), "8a5d2f0c-1111-4a4a-9b9b-123456789abc");
  assert.equal(d.cleanDeviceId("local-abcd1234"), "local-abcd1234");
  assert.equal(d.cleanDeviceId("bad id with spaces"), "");
  assert.equal(d.cleanDeviceId(undefined), "");
});

test("codes look like ABC-DEF, avoid look-alike letters, and are typed loosely", () => {
  const c = d.createJoinCode(room, "devices", "t1", now);
  assert.match(c.code, /^[A-HJKMNP-Z2-9]{3}-[A-HJKMNP-Z2-9]{3}$/);
  assert.equal(c.expiresAt, now + d.CODE_MINUTES * 60_000);
  assert.equal(d.normCode(" " + c.code.toLowerCase().replace("-", " ") + " "), c.code.replace("-", ""));
  // A new code of the same kind replaces the old one; the other kind is separate.
  const c2 = d.createJoinCode(room, "devices", "t1", now);
  d.createJoinCode(room, "students", "t1", now);
  assert.deepEqual(d.activeJoinCodes(room, now).map((x) => [x.kind, x.code]).sort(), [["devices", c2.code], ["students", d.activeJoinCodes(room, now).find((x) => x.kind === "students")!.code]].sort());
  assert.equal(d.redeemJoinCode(c.code, { email: "kid@school.test", deviceId: "local-dev1" }, now).ok, false, "replaced code no longer works");
});

test("a Chromebook code ties the Chromebook to the class, not the student", () => {
  d.recordDevice("dev-1", { serial: "5CD123", assetId: "", location: "", email: "kid1@school.test" }, now);
  const c = d.activeJoinCodes(room, now).find((x) => x.kind === "devices")!;
  const r = d.redeemJoinCode(c.code, { email: "kid1@school.test", deviceId: "dev-1" }, now);
  assert.deepEqual(r, { ok: true, kind: "devices", classId: room, className: "Room 204", already: false });
  assert.deepEqual([...d.classDeviceIds(room)], ["dev-1"]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM class_students WHERE class_id = ?").get(room) as { n: number }).n, 0);
  assert.equal((d.redeemJoinCode(c.code, { email: "kid2@school.test", deviceId: "dev-1" }, now) as any).already, true);
  assert.deepEqual(d.classIdsForDevice("dev-1"), [room]);
});

test("a Chromebook code needs an identified Chromebook", () => {
  const c = d.activeJoinCodes(room, now).find((x) => x.kind === "devices")!;
  const r = d.redeemJoinCode(c.code, { email: "kid@school.test", deviceId: "" }, now);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /school-managed/);
});

test("a student code adds the student; a Chromebook can be in several classes", () => {
  const s = d.createJoinCode(algebra, "students", "t1", now);
  const r = d.redeemJoinCode(s.code, { email: "Kid1@School.test", deviceId: "dev-1" }, now);
  assert.equal(r.ok && r.className, "Algebra (Period 2)");
  assert.ok(db.prepare("SELECT 1 FROM class_students WHERE class_id = ? AND student_email = 'kid1@school.test'").get(algebra));
  assert.deepEqual([...d.classDeviceIds(algebra)], [], "a student code doesn't add the Chromebook");
  const c = d.createJoinCode(bio, "devices", "t2", now);
  d.redeemJoinCode(c.code, { email: "kid1@school.test", deviceId: "dev-1" }, now);
  assert.deepEqual(d.classIdsForDevice("dev-1").sort(), [room, bio].sort());
});

test("expired and unknown codes are refused", () => {
  const c = d.createJoinCode(algebra, "students", "t1", now);
  assert.equal(d.redeemJoinCode(c.code, { email: "a@b.test", deviceId: "" }, c.expiresAt).ok, false);
  assert.equal(d.redeemJoinCode("ZZZ-ZZZ", { email: "a@b.test", deviceId: "" }, now).ok, false);
  assert.equal(d.redeemJoinCode("", { email: "a@b.test", deviceId: "" }, now).ok, false);
  assert.deepEqual(d.activeJoinCodes(algebra, c.expiresAt), []);
  assert.ok(d.stopJoinCode(room, "students"));
  assert.ok(!d.activeJoinCodes(room, now).some((x) => x.kind === "students"));
});

test("labels, renaming, and who may manage a Chromebook", () => {
  assert.equal(d.getDevice("dev-1")!.label, "Chromebook dev-1"); // never the serial number
  assert.equal("serial" in d.getDevice("dev-1")!, false);
  d.recordDevice("dev-2", { assetId: "CART-A-07", email: "kid2@school.test" }, now);
  assert.equal(d.getDevice("dev-2")!.label, "CART-A-07");
  assert.ok(d.canManageDevice(t1, "dev-1"));
  assert.ok(!d.canManageDevice(t1, "dev-2"), "not in any of t1's classes");
  assert.ok(d.canManageDevice(admin, "dev-2"));
  d.renameDevice("dev-1", "  Seat 10 ");
  assert.equal(d.getDevice("dev-1")!.label, "Seat 10");
  d.recordDevice("dev-1", { serial: "5CD123", email: "kid3@school.test" }, now + 1); // reconnect keeps the name
  assert.equal(d.getDevice("dev-1")!.name, "Seat 10");
  assert.equal(d.getDevice("dev-1")!.lastEmail, "kid3@school.test");
});

test("teachers see Chromebooks in their own classes; removing one; deleting the class", () => {
  const vis1 = d.deviceIdsVisibleTo(t1) as Set<string>;
  const vis2 = d.deviceIdsVisibleTo(t2) as Set<string>;
  assert.deepEqual([...vis1], ["dev-1"]);
  assert.deepEqual([...vis2], ["dev-1"]);
  assert.equal(d.deviceIdsVisibleTo(admin), "all");
  // Sorting puts Seat 2 before Seat 10.
  db.prepare("INSERT INTO class_devices (class_id, device_id, added_at) VALUES (?, 'dev-2', ?)").run(room, now);
  d.renameDevice("dev-2", "Seat 2");
  assert.deepEqual(d.classDevices(room).map((x) => x.label), ["Seat 2", "Seat 10"]);
  assert.ok(d.removeDeviceFromClass(room, "dev-2"));
  assert.ok(!d.removeDeviceFromClass(room, "dev-2"));
  db.prepare("DELETE FROM classes WHERE id = ?").run(bio);
  assert.deepEqual(d.classIdsForDevice("dev-1"), [room]);
});
