// branding.ts: the school's own logo (Settings > School), shown on the dashboard header, the sign-in page and the
// Chromebooks' block and lock pages. Without one, everything shows the plain red box.
//
// The picture is kept in the settings table as base64 (it is small: at most LOGO_MAX_BYTES) with a version number
// that changes on every upload, so pages can ask for /school-logo?v=<version> and cache it. Only PNG, JPEG, GIF and
// WebP are accepted (no SVG: an SVG opened on its own could run script on the dashboard's address).
import { deleteSetting, getSetting, setSetting } from "./config.js";

export const LOGO_MAX_BYTES = 512 * 1024;
const TYPES: Record<string, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

export interface Logo { type: string; data: Buffer; version: number }

export function getLogo(): Logo | null {
  const raw = getSetting("ui.logo");
  if (!raw) return null;
  try {
    const x = JSON.parse(raw) as { type: string; b64: string; v: number };
    return { type: x.type, data: Buffer.from(x.b64, "base64"), version: x.v };
  } catch {
    return null;
  }
}

/** The current logo's version (0 = no logo), for cache-busting links. */
export const logoVersion = () => getLogo()?.version ?? 0;

/** Saves a logo sent as a data: URL. Throws an Error with a message for the admin when it isn't a usable picture. */
export function setLogo(dataUrl: unknown): number {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl ?? ""));
  if (!m || !Object.hasOwn(TYPES, m[1])) throw new Error("Pick a PNG, JPEG, GIF or WebP picture.");
  const data = Buffer.from(m[2], "base64");
  if (!data.length) throw new Error("That picture is empty.");
  if (data.length > LOGO_MAX_BYTES) throw new Error(`That picture is too big. Use one under ${LOGO_MAX_BYTES / 1024} KB.`);
  if (!TYPES[m[1]](data)) throw new Error("That file isn't really a " + m[1].slice(6).toUpperCase() + " picture.");
  const v = Date.now();
  setSetting("ui.logo", JSON.stringify({ type: m[1], b64: data.toString("base64"), v }));
  return v;
}

export function clearLogo(): void {
  deleteSetting("ui.logo");
}
