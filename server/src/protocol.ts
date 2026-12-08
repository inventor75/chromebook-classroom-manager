// protocol.ts: the version of the conversation between the Chromebook extension and this server.
// Used by index.ts (checks ?proto= when a Chromebook connects, sends `hello`) and routes.ts.
// The extension's side of this is in extension/background.js.
//
// Extensions update themselves (the school's Google Admin pulls new versions from wherever the extension is hosted),
// while a school's server only changes when its admin updates it. So the two are often on different versions.
// The rules that keep that safe:
//   - The extension tells the server its protocol number when it connects (`proto`), and its version (`ext`).
//     An old extension that sends nothing counts as protocol 1.
//   - The server tells the extension its own protocol number in a `hello` message.
//   - Each side ignores messages it doesn't understand, instead of failing.
//   - A change that would break the previous version must bump the number, and the server keeps accepting the
//     previous number for at least one release (MIN_EXTENSION_PROTOCOL).

/** What this server speaks. Bump when messages change in a way older extensions can't ignore. */
export const SERVER_PROTOCOL = 1;

/** The oldest extension protocol this server still serves. */
export const MIN_EXTENSION_PROTOCOL = 1;

/** Reads the protocol number an extension reported; missing or odd values mean protocol 1 (the first version). */
export function parseProtocol(value: unknown): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
}

/** Reads the extension's own version string (like "0.6.0"), keeping only safe characters. */
export function parseExtVersion(value: unknown): string {
  const v = String(value ?? "").slice(0, 20);
  return /^[0-9][0-9.]*$/.test(v) ? v : "unknown";
}

/** True if this server can still talk to an extension that speaks `proto`. */
export const isSupportedProtocol = (proto: number) => proto >= MIN_EXTENSION_PROTOCOL;
