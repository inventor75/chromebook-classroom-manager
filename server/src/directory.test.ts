// Tests for directory.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/directory.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";

process.env.DB_PATH = ":memory:";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cm-dir-test-"));
for (const k of ["GOOGLE_SERVICE_ACCOUNT_FILE", "DIRECTORY_ADMIN_EMAIL", "ADMIN_EMAILS"]) delete process.env[k];
const dir = await import("./directory.js");
const { setConfig } = await import("./config.js");
const { defaultGoogleKeyFile } = await import("./paths.js");

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const goodKey = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "service_account",
    project_id: "demo",
    client_email: "sync@demo.iam.gserviceaccount.com",
    client_id: "123456789012345678901",
    private_key: pem,
    ...over,
  });

beforeEach(() => {
  fs.rmSync(defaultGoogleKeyFile(), { force: true });
  setConfig("DIRECTORY_ADMIN_EMAIL", "");
  delete process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
});

test("a real-looking key is accepted and saved privately; the summary never includes the private key", () => {
  assert.equal(dir.directoryConfigured(), false);
  dir.saveServiceAccountKey(goodKey());
  const s = dir.keySummary();
  assert.deepEqual(s, { present: true, clientEmail: "sync@demo.iam.gserviceaccount.com", clientId: "123456789012345678901" });
  assert.ok(!JSON.stringify(s).includes("PRIVATE KEY"));
  if (process.platform !== "win32") assert.equal(fs.statSync(defaultGoogleKeyFile()).mode & 0o777, 0o600);
  assert.equal(dir.directoryConfigured(), false, "still needs the admin email");
  setConfig("DIRECTORY_ADMIN_EMAIL", "boss@school.test");
  assert.equal(dir.directoryConfigured(), true);
});

test("wrong files are refused with a readable reason, and nothing is saved", () => {
  for (const [text, why] of [
    ["not json", /isn't JSON/],
    [JSON.stringify({ type: "authorized_user" }), /service-account/],
    [goodKey({ private_key: "nope" }), /private key/],
    [goodKey({ client_email: "" }), /client_email/],
    [goodKey({ client_id: undefined }), /client_id/],
  ] as const) {
    assert.throws(() => dir.saveServiceAccountKey(text), why);
  }
  assert.equal(fs.existsSync(defaultGoogleKeyFile()), false);
});

test("removing the key turns sync off", () => {
  dir.saveServiceAccountKey(goodKey());
  setConfig("DIRECTORY_ADMIN_EMAIL", "boss@school.test");
  dir.removeServiceAccountKey();
  assert.equal(dir.keySummary().present, false);
  assert.equal(dir.directoryConfigured(), false);
});

test("a key set by the environment can't be replaced or removed from the web page", () => {
  process.env.GOOGLE_SERVICE_ACCOUNT_FILE = path.join(os.tmpdir(), "somewhere.json");
  assert.throws(() => dir.saveServiceAccountKey(goodKey()), /environment/);
  assert.throws(() => dir.removeServiceAccountKey(), /environment/);
});
