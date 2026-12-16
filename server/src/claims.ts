// claims.ts: "Lock in my Chromebooks", for rooms where two or more teachers share one cart.
//
// A Chromebook can be tied to many classes (class_devices, devices.ts). When two of those classes run at the same
// time, both teachers would see and control every Chromebook on the cart. A claim says "this Chromebook is in this
// class right now": while it lasts, the Chromebook counts only for the class that claimed it, so the other class's
// teacher no longer sees it, and that class's locks, modes and messages no longer reach it.
//
// A teacher presses "Lock in" once their students have signed in: every Chromebook of the class that is online and
// not already claimed is claimed for that class (first come, first served). The second teacher gets the leftovers.
// Claims are kept only in memory and only while the class is in session (history.ts): End class, a class that
// nobody has touched for IDLE_LIMIT_MS, or a server restart ends them. A teacher can also let go of one Chromebook
// ("Not in my class") or of all of them ("Unlock Chromebooks").
//
// Students added to a class by account (email) are not affected: claims are only about Chromebooks.
// Used only by index.ts. Seat numbers / picking a range of Chromebooks (planned for later) would create the same
// claims, just chosen by number instead of by who is online.
import { sessionRunning } from "./history.js";

export interface Claim {
  classId: number;
  by: string; // the teacher's name (or email) who pressed Lock in, shown to the other teacher
  at: number;
}

const claims = new Map<string, Claim>(); // hardware device ID -> claim

/** The claim on a Chromebook, if there is one and its class is still in session. */
export function claimOf(hw: string): Claim | null {
  if (!hw) return null;
  const c = claims.get(hw);
  if (!c) return null;
  if (!sessionRunning(c.classId)) {
    claims.delete(hw);
    return null;
  }
  return c;
}

/** Whether a Chromebook may count for this class: it isn't claimed, or it is claimed by this class. */
export const freeFor = (hw: string, classId: number) => {
  const c = claimOf(hw);
  return !c || c.classId === classId;
};

/** Claims each of `hws` for the class unless another class holds it. Returns how many were newly claimed. */
export function claim(classId: number, hws: Iterable<string>, by: string, now = Date.now()): number {
  let n = 0;
  for (const hw of hws) {
    if (!hw || !freeFor(hw, classId) || claims.get(hw)?.classId === classId) continue;
    claims.set(hw, { classId, by, at: now });
    n++;
  }
  return n;
}

/** Lets go of some (or, with no list, all) of a class's Chromebooks. Returns how many were released. */
export function release(classId: number, hws?: Iterable<string>): number {
  let n = 0;
  const only = hws ? new Set(hws) : null;
  for (const [hw, c] of claims) {
    if (c.classId !== classId || (only && !only.has(hw))) continue;
    claims.delete(hw);
    n++;
  }
  return n;
}

/** Chromebooks a class holds right now. */
export function claimedBy(classId: number): string[] {
  const out: string[] = [];
  for (const hw of [...claims.keys()]) if (claimOf(hw)?.classId === classId) out.push(hw);
  return out;
}

/** Drops claims whose class is no longer in session. Returns true if any were dropped. */
export function pruneClaims(): boolean {
  let gone = false;
  for (const hw of [...claims.keys()]) if (!claimOf(hw)) gone = true;
  return gone;
}

/** For tests. */
export const clearClaims = () => claims.clear();
