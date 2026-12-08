// screen.ts: screen-picture settings. Used by routes.ts (/api/settings/screen) and index.ts (sent inside every
// {type:"monitor"} message; the extension's capture loop is in extension/background.js).
//
// How often, how big and how sharp the pictures of students' screens are. An admin sets this in Settings → Screen
// pictures. The server hands the numbers to each Chromebook's extension whenever it starts or changes watching, so
// changing them needs no extension update. Faster, bigger and sharper pictures cost the server (and the school network)
// more: see docs/SIZING.md.
import { getSetting, setSetting } from "./config.js";

export interface ScreenSettings {
  thumbMs: number; // time between pictures of each student in the class grid
  thumbWidth: number; // picture width in pixels
  thumbQuality: number; // JPEG quality, 20 to 90
  fullMs: number; // time between pictures of the one student a teacher zoomed in on
  fullWidth: number;
  fullQuality: number;
}

/** Ready-made choices. "balanced" is what a new server starts with. */
export const SCREEN_PRESETS: Record<string, ScreenSettings> = {
  low: { thumbMs: 3000, thumbWidth: 240, thumbQuality: 35, fullMs: 1000, fullWidth: 960, fullQuality: 50 },
  balanced: { thumbMs: 1000, thumbWidth: 320, thumbQuality: 40, fullMs: 500, fullWidth: 1280, fullQuality: 60 },
  high: { thumbMs: 500, thumbWidth: 480, thumbQuality: 55, fullMs: 500, fullWidth: 1600, fullQuality: 75 },
};

// Chrome lets an extension take only about two screen pictures a second, so nothing goes below 500 ms.
const LIMITS = {
  thumbMs: [500, 10_000], thumbWidth: [160, 640], thumbQuality: [20, 90],
  fullMs: [500, 10_000], fullWidth: [640, 1920], fullQuality: [20, 90],
} as const;

const num = (v: unknown, key: keyof ScreenSettings, fallback: number) => {
  const n = Number(v);
  const [lo, hi] = LIMITS[key];
  return Number.isFinite(n) && v !== "" && v !== null ? Math.round(Math.min(hi, Math.max(lo, n))) : fallback;
};

export function cleanScreen(raw: any, base: ScreenSettings = SCREEN_PRESETS.balanced): ScreenSettings {
  const out = {} as ScreenSettings;
  for (const k of Object.keys(LIMITS) as (keyof ScreenSettings)[]) out[k] = num(raw?.[k], k, base[k]);
  return out;
}

export function screenSettings(): ScreenSettings {
  try {
    const saved = getSetting("screen.settings");
    if (saved) return cleanScreen(JSON.parse(saved));
  } catch { /* use the defaults */ }
  return { ...SCREEN_PRESETS.balanced };
}

export function saveScreenSettings(b: any): ScreenSettings {
  const next = cleanScreen(b, screenSettings());
  setSetting("screen.settings", JSON.stringify(next));
  return next;
}

/** What goes to the extension (it clamps these again on its side). */
export const screenForExtension = () => screenSettings();
