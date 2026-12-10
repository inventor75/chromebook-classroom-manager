// lastframes.ts: the last screen picture of each student, kept after they go offline or idle, for the dashboard's
// "All students" view (a teacher sees what an absent or idle student was last working on, and when).
//
// Kept in server memory only, never written to disk: a restart forgets them all. One picture per student (the newest),
// dropped after MAX_AGE_MS, and when a teacher ends the class. Only grid-sized pictures are kept (the big zoomed-in
// ones are skipped), so the memory used stays small: about 20 to 40 KB per student with the default screen settings.
// Written from index.ts on every relayed {type:"frame"}; read when a dashboard starts watching a class
// ({type:"lastFrames"} to that teacher, only for students of the class they may watch).

export interface LastFrame {
  email: string;
  image: string; // data:image/jpeg;base64,...
  url: string;
  title: string;
  ts: number; // when the server got it
}

export const MAX_AGE_MS = 12 * 3600_000; // a school day
export const MAX_IMAGE_CHARS = 200_000; // bigger pictures (zoomed-in view) are not kept
const MAX_STUDENTS = 5000; // the oldest go first past this

const last = new Map<string, LastFrame>(); // email -> newest picture (Map order = oldest update first)

/** Remembers a student's newest picture. Pictures that are missing or too big are ignored. */
export function rememberFrame(f: LastFrame) {
  if (!f.image || f.image.length > MAX_IMAGE_CHARS) return;
  last.delete(f.email); // re-insert so the Map stays ordered by time
  last.set(f.email, { email: f.email, image: f.image, url: f.url, title: f.title, ts: f.ts });
  while (last.size > MAX_STUDENTS) last.delete(last.keys().next().value!);
}

/** The newest picture of each of these students, if one was taken in the last MAX_AGE_MS. */
export function lastFramesFor(emails: Iterable<string>, now = Date.now()): LastFrame[] {
  const out: LastFrame[] = [];
  for (const e of emails) {
    const f = last.get(e);
    if (!f) continue;
    if (now - f.ts > MAX_AGE_MS) last.delete(e);
    else out.push(f);
  }
  return out;
}

/** Forgets these students' pictures (End class). */
export function forgetFrames(emails: Iterable<string>) {
  for (const e of emails) last.delete(e);
}

/** Drops pictures older than MAX_AGE_MS. Called every few minutes from index.ts. */
export function pruneFrames(now = Date.now()) {
  for (const [e, f] of last) if (now - f.ts > MAX_AGE_MS) last.delete(e);
}

export const frameCount = () => last.size;
