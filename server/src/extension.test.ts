// Tests for extension.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/extension.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
for (const k of ["EXTENSION_ID", "EXTENSION_UPDATE_URL", "STUDENT_KEY"]) delete process.env[k];
const ext = await import("./extension.js");
const proto = await import("./protocol.js");

const GOOD_ID = "abcdefghijklmnopabcdefghijklmnop";

test("extension ids are 32 letters a-p", () => {
  assert.ok(ext.isExtensionId(GOOD_ID));
  for (const bad of ["", "short", GOOD_ID + "a", GOOD_ID.replace("a", "z"), GOOD_ID.toUpperCase()]) assert.equal(ext.isExtensionId(bad), false);
});

test("with nothing set (the shipped defaults file is empty) the extension is not configured", () => {
  const i = ext.extensionInfo();
  assert.equal(i.configured, false);
});

test("an id and an https update address from the environment make it configured", () => {
  process.env.EXTENSION_ID = GOOD_ID;
  process.env.EXTENSION_UPDATE_URL = "https://ext.example.org/classroom/update.xml";
  assert.deepEqual(ext.extensionInfo(), { id: GOOD_ID, updateUrl: "https://ext.example.org/classroom/update.xml", configured: true });
});

test("an http update address or a bad id is rejected, not half-shown", () => {
  process.env.EXTENSION_ID = GOOD_ID;
  process.env.EXTENSION_UPDATE_URL = "http://ext.example.org/update.xml";
  assert.deepEqual(ext.extensionInfo(), { id: GOOD_ID, updateUrl: "", configured: false });
  process.env.EXTENSION_UPDATE_URL = "https://ext.example.org/update.xml";
  process.env.EXTENSION_ID = "nope";
  assert.deepEqual(ext.extensionInfo(), { id: "", updateUrl: "https://ext.example.org/update.xml", configured: false });
  delete process.env.EXTENSION_ID;
  delete process.env.EXTENSION_UPDATE_URL;
});

test("https server addresses become wss, localhost http becomes ws", () => {
  assert.equal(ext.wsUrlFor("https://classroom.school.org"), "wss://classroom.school.org");
  assert.equal(ext.wsUrlFor("http://localhost:3000"), "ws://localhost:3000");
});

test("the policy has exactly the shape Google Admin expects", () => {
  assert.deepEqual(ext.policyFor("https://classroom.school.org", "k123"), {
    serverUrl: { Value: "wss://classroom.school.org" },
    studentKey: { Value: "k123" },
  });
});

test("protocol numbers: missing or odd values mean 1; supported check", () => {
  assert.equal(proto.parseProtocol(undefined), 1);
  assert.equal(proto.parseProtocol("abc"), 1);
  assert.equal(proto.parseProtocol("2"), 2);
  assert.equal(proto.parseProtocol("-4"), 1);
  assert.equal(proto.parseProtocol("99999"), 1);
  assert.equal(proto.isSupportedProtocol(1), true);
  assert.equal(proto.isSupportedProtocol(proto.MIN_EXTENSION_PROTOCOL - 1), false);
});

test("a newer extension than this server is still accepted (it adapts to our hello)", () => {
  assert.equal(proto.isSupportedProtocol(proto.SERVER_PROTOCOL + 3), true);
});

test("extension version strings are cleaned", () => {
  assert.equal(proto.parseExtVersion("0.6.0"), "0.6.0");
  assert.equal(proto.parseExtVersion("<script>"), "unknown");
  assert.equal(proto.parseExtVersion(undefined), "unknown");
});
