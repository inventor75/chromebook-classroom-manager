// Tests for config.ts (node:test, run through tsx). Run all: cd server && npm test.
// Run just this file: npx tsx --test src/config.test.ts   (uses a fresh in-memory database, never classroom.db)
import { test } from "node:test";
import assert from "node:assert/strict";

// Use a throwaway in-memory database. This must be set before db.ts is loaded, hence the dynamic imports.
process.env.DB_PATH = ":memory:";
const { getConfig, setConfig, getSetting, setSetting, deleteSetting } = await import("./config.js");

test("settings can be saved, read, overwritten and deleted", () => {
  assert.equal(getSetting("a"), undefined);
  setSetting("a", "1");
  assert.equal(getSetting("a"), "1");
  setSetting("a", "2");
  assert.equal(getSetting("a"), "2");
  deleteSetting("a");
  assert.equal(getSetting("a"), undefined);
});

test("getConfig falls back to the default when nothing is set", () => {
  delete process.env.TEST_CFG_ONE;
  assert.equal(getConfig("TEST_CFG_ONE"), "");
  assert.equal(getConfig("TEST_CFG_ONE", "fallback"), "fallback");
});

test("a value saved in the database is used", () => {
  delete process.env.TEST_CFG_TWO;
  setConfig("TEST_CFG_TWO", "from-db");
  assert.equal(getConfig("TEST_CFG_TWO", "fallback"), "from-db");
});

test("an environment variable beats the database", () => {
  setConfig("TEST_CFG_THREE", "from-db");
  process.env.TEST_CFG_THREE = "from-env";
  assert.equal(getConfig("TEST_CFG_THREE"), "from-env");
});

test("an empty environment variable counts as not set", () => {
  setConfig("TEST_CFG_FOUR", "from-db");
  process.env.TEST_CFG_FOUR = "";
  assert.equal(getConfig("TEST_CFG_FOUR"), "from-db");
});
