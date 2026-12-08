// extension.ts: what the Settings page tells an admin about installing the Chromebook extension (its ID, update
// address and the policy JSON to paste into Google Admin). Used only by routes.ts (/api/settings/extension and
// /api/settings/security). Install guide: deploy/EXTENSION.md and docs/GOOGLE-ADMIN.md.
// Note: a school CAN still serve its own build at /ext/ (index.ts, extensionDistDir in paths.ts) for testing or
// self-hosting; then point EXTENSION_ID / EXTENSION_UPDATE_URL at it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig } from "./config.js";
import { studentKey } from "./secrets.js";

// Where Chromebooks get the extension from, and what to tell the admin to paste into Google Admin.
//
// The extension is NOT built or served by a school's own server. It is published once by the project maintainer (or
// by anyone who forks this project and hosts their own copy). A school adds it in Google Admin by its ID and update
// address, then sets its own server address and student key in the policy.
//
// The ID and update address default to the values in server/extension-defaults.json (filled in by whoever builds the
// release) and can be overridden with the EXTENSION_ID / EXTENSION_UPDATE_URL settings, for forks or self-hosting.

const DEFAULTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "extension-defaults.json");

function readDefaults(): { id: string; updateUrl: string } {
  try {
    const j = JSON.parse(fs.readFileSync(DEFAULTS_FILE, "utf8"));
    return { id: String(j.id ?? ""), updateUrl: String(j.updateUrl ?? "") };
  } catch {
    return { id: "", updateUrl: "" };
  }
}

/** Chrome extension IDs are 32 letters from a to p. */
export const isExtensionId = (s: string) => /^[a-p]{32}$/.test(s);

export interface ExtensionInfo {
  id: string;
  updateUrl: string;
  /** True when both values are present and valid, so the admin can be shown real install instructions. */
  configured: boolean;
}

export function extensionInfo(): ExtensionInfo {
  const d = readDefaults();
  const id = (getConfig("EXTENSION_ID") || d.id).trim().toLowerCase();
  const updateUrl = (getConfig("EXTENSION_UPDATE_URL") || d.updateUrl).trim();
  const idOk = isExtensionId(id);
  const urlOk = /^https:\/\/[^\s]+$/.test(updateUrl);
  return { id: idOk ? id : "", updateUrl: urlOk ? updateUrl : "", configured: idOk && urlOk };
}

/** The WebSocket address for a public server address: https -> wss, http (localhost testing only) -> ws. */
export function wsUrlFor(publicUrl: string): string {
  return publicUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
}

/** The value an admin pastes into "Policy for extensions" in Google Admin. */
export function policyFor(publicUrl: string, key = studentKey()) {
  return {
    serverUrl: { Value: wsUrlFor(publicUrl) },
    studentKey: { Value: key },
  };
}
