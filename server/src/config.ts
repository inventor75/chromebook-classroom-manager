import { db } from "./db.js";

/**
 * Settings that survive restarts live in the `settings` table (one row per key, value stored as text).
 * Other parts of the program keep their own keys there too (for example the directory-sync settings).
 */
export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function deleteSetting(key: string): void {
  db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

/**
 * Looks up a configuration value such as GOOGLE_CLIENT_ID. The order of precedence is:
 *   1. an environment variable (or a line in .env), so existing installs and Docker `environment:` keep working
 *   2. the value saved in the database (this is where the setup wizard will store things)
 *   3. the fallback
 * An empty environment variable counts as "not set".
 */
export function getConfig(name: string, fallback = ""): string {
  const fromEnv = process.env[name];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return getSetting(`config.${name}`) ?? fallback;
}

/** Saves a configuration value in the database. An environment variable of the same name still wins when set. */
export function setConfig(name: string, value: string): void {
  setSetting(`config.${name}`, value);
}
