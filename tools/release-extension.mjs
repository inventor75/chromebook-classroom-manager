#!/usr/bin/env node
// One-command release of the self-hosted student extension: picks the next version, packs and signs it
// (tools/pack-extension.mjs), checks the result, then publishes it to the folder your extension host serves.
// Chromebooks pick it up on their next update check (Chrome polls update.xml every few hours). No dependencies (Node 22.2+).
//
//   node tools/release-extension.mjs --dry-run          # build + check everything, change nothing
//   node tools/release-extension.mjs                    # release: next patch version (or the manifest's, if already raised)
//   node tools/release-extension.mjs minor              # or: patch | minor | major | 1.2.3
//
// Options
//   --dry-run      Build and check in a temporary folder, show what would change, then stop. Nothing is written.
//   --config FILE  Release settings (default: $CLASSROOM_EXT_RELEASE_CONFIG, else ~/.config/classroom/extension-release.json)
//   --commit       After publishing, commit the raised version in extension/manifest.json.
//   --allow-dirty  Release even if extension/ has uncommitted changes (normally refused: the release wouldn't match git).
//   --no-check     Skip fetching the public update.xml afterwards.
//   --yes          Don't ask "Publish?" (for scripts).
//
// The settings file lives OUTSIDE the repository, because it names your host and your key:
//   {
//     "url":    "https://ext.example.org",        // public https address of the extension host
//     "prefix": "",                               // path on that host ("" = served at the root; the Classroom server's own /ext route uses "/ext")
//     "key":    "/path/outside/repo/key.pem",     // signing key (never commit it)
//     "dist":   "/path/to/extension-dist",        // folder the host serves update.xml and the .crx files from
//     "id":     "<32-letter extension ID>",       // expected ID; the release is refused if the key gives a different one
//     "backupDir": "/path/for/old/update.xml"     // optional; default: the folder above "dist"
//   }
//
// Order of writes: the new .crx first, then update.xml (atomically, by rename), so Chrome is never pointed at a file
// that isn't there. The previous update.xml is kept as update.xml.bak-<old version> in backupDir. Chrome only moves
// forward, so to undo a bad release, publish a new, higher version with the old code (see deploy/RELEASING-EXTENSION.md).
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const die = (m) => { console.error("\nERROR: " + m); process.exit(1); };
const step = (m) => console.log("• " + m);
const home = (p) => p.replace(/^~(?=$|\/)/, os.homedir());

// ---- arguments ----
const opts = { dryRun: false, commit: false, allowDirty: false, check: true, yes: false, config: null, bump: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--dry-run" || a === "-n") opts.dryRun = true;
  else if (a === "--commit") opts.commit = true;
  else if (a === "--allow-dirty") opts.allowDirty = true;
  else if (a === "--no-check") opts.check = false;
  else if (a === "--yes" || a === "-y") opts.yes = true;
  else if (a === "--config") opts.config = argv[++i];
  else if (a === "--help" || a === "-h") { console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\nimport ")[0]); process.exit(0); }
  else if (!a.startsWith("-") && !opts.bump) opts.bump = a;
  else die(`unknown option ${a} (see --help)`);
}

// ---- versions ----
const parseV = (v) => (/^\d+(\.\d+){0,3}$/.test(v ?? "") ? v.split(".").map(Number) : null);
const cmpV = (a, b) => { const x = parseV(a), y = parseV(b); for (let i = 0; i < 4; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };
function bumpV(v, kind) {
  const [maj = 0, min = 0, pat = 0] = parseV(v);
  if (kind === "major") return `${maj + 1}.0.0`;
  if (kind === "minor") return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

// ---- settings ----
const configPath = path.resolve(home(opts.config ?? process.env.CLASSROOM_EXT_RELEASE_CONFIG ?? "~/.config/classroom/extension-release.json"));
if (!fs.existsSync(configPath)) die(`no release settings at ${configPath}. Create it (see the top of this file) or pass --config.`);
let cfg;
try { cfg = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch (e) { die(`${configPath} is not valid JSON: ${e.message}`); }
const inRepo = (p) => { const r = path.relative(root, p); return !r.startsWith("..") && !path.isAbsolute(r); };
if (inRepo(configPath)) die("keep the release settings file OUTSIDE the repository.");
const base = String(cfg.url ?? "").replace(/\/+$/, "");
const prefix = String(cfg.prefix ?? "").replace(/\/+$/, "");
const keyPath = path.resolve(home(String(cfg.key ?? "")));
const dist = path.resolve(home(String(cfg.dist ?? "")));
const backupDir = path.resolve(home(String(cfg.backupDir ?? path.dirname(dist))));
if (!/^https:\/\//.test(base)) die(`"url" in ${configPath} must start with https://`);
if (!cfg.key || !fs.existsSync(keyPath)) die(`signing key not found: ${keyPath}. Releases never create a new key (that would change the extension ID).`);
if (inRepo(keyPath)) die("the signing key must be OUTSIDE the repository.");
if (!cfg.dist || !fs.statSync(dist, { throwIfNoEntry: false })?.isDirectory()) die(`"dist" folder not found: ${dist}`);
if (!/^[a-p]{32}$/.test(cfg.id ?? "")) die(`"id" in ${configPath} must be the 32-letter extension ID.`);

console.log(opts.dryRun ? "DRY RUN: nothing will be written.\n" : "");

// ---- what's in the repo, what's published ----
const manifestPath = path.join(root, "extension", "manifest.json");
const manifestText = fs.readFileSync(manifestPath, "utf8");
let repoVersion;
try { repoVersion = JSON.parse(manifestText).version; } catch (e) { die(`extension/manifest.json is not valid JSON: ${e.message}`); }
if (!parseV(repoVersion)) die(`extension/manifest.json has an unusual version "${repoVersion}"`);

const updatePath = path.join(dist, "update.xml");
const liveXml = fs.existsSync(updatePath) ? fs.readFileSync(updatePath, "utf8") : "";
const liveVersion = /<updatecheck\b[^>]*\bversion=['"]([^'"]+)['"]/.exec(liveXml)?.[1] ?? null;
const liveId = /<app\b[^>]*\bappid=['"]([^'"]+)['"]/.exec(liveXml)?.[1] ?? null;
if (liveId && liveId !== cfg.id) die(`the published update.xml is for ${liveId}, but the settings say ${cfg.id}. Check "dist".`);
step(`Repo manifest: ${repoVersion}    Published: ${liveVersion ?? "(nothing yet)"}`);

// Base the bump on whichever is newer, so a release never goes backwards or repeats a version.
const ahead = liveVersion && parseV(liveVersion) ? (cmpV(repoVersion, liveVersion) > 0 ? repoVersion : liveVersion) : repoVersion;
let version;
if (!opts.bump) version = liveVersion && cmpV(repoVersion, liveVersion) > 0 ? repoVersion : bumpV(ahead, "patch");
else if (["patch", "minor", "major"].includes(opts.bump)) version = bumpV(ahead, opts.bump);
else if (parseV(opts.bump)) version = opts.bump;
else die(`"${opts.bump}" isn't patch, minor, major or a version like 1.2.3`);
if (liveVersion && parseV(liveVersion) && cmpV(version, liveVersion) <= 0) die(`${version} is not newer than the published ${liveVersion}. Chromebooks only take higher versions.`);
step(`Releasing:     ${version}`);

// ---- the code that will ship ----
let dirty = "";
try { dirty = execFileSync("git", ["status", "--porcelain", "--", "extension"], { cwd: root, encoding: "utf8" }).trim(); } catch { /* not a git checkout */ }
let commit = "";
try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch { /* ignore */ }
if (dirty) {
  const msg = `extension/ has uncommitted changes, so this release wouldn't match any commit:\n${dirty.replace(/^/gm, "    ")}`;
  if (opts.dryRun || opts.allowDirty) console.log("  WARNING: " + msg); else die(msg + "\n  Commit them first, or pass --allow-dirty.");
}
for (const f of fs.readdirSync(path.join(root, "extension"))) {
  if (!f.endsWith(".js")) continue;
  try { execFileSync(process.execPath, ["--check", path.join(root, "extension", f)], { stdio: "pipe" }); }
  catch (e) { die(`extension/${f} has a syntax error:\n${e.stderr}`); }
}
step(`Code:          extension/ at ${commit || "(no git)"}${dirty ? " + uncommitted changes" : ""}; scripts pass a syntax check`);

// ---- pack into a scratch folder ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ext-release-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
try {
  execFileSync(process.execPath, [path.join(root, "tools", "pack-extension.mjs"),
    "--url", base, "--prefix", prefix, "--key", keyPath, "--out", tmp, "--version", version], { stdio: "pipe" });
} catch (e) { die(`packing failed:\n${e.stderr || e.stdout}`); }
const crxName = `classroom-${version}.crx`;
const crx = fs.readFileSync(path.join(tmp, crxName));
const newXml = fs.readFileSync(path.join(tmp, "update.xml"), "utf8");

// ---- check the package: signature, ID, contents ----
function readVarint(buf, pos) { let n = 0, mul = 1, b; do { b = buf[pos++]; n += (b & 127) * mul; mul *= 128; } while (b & 128); return [n, pos]; }
function fields(buf) { // protobuf length-delimited fields -> [{num, data}]
  const out = []; let pos = 0;
  while (pos < buf.length) {
    let tag, len; [tag, pos] = readVarint(buf, pos);
    if ((tag & 7) !== 2) throw new Error("unexpected field type in CRX header");
    [len, pos] = readVarint(buf, pos);
    out.push({ num: Math.floor(tag / 8), data: buf.subarray(pos, pos + len) }); pos += len;
  }
  return out;
}
function checkCrx(buf) {
  if (buf.toString("latin1", 0, 4) !== "Cr24" || buf.readUInt32LE(4) !== 3) throw new Error("not a CRX3 file");
  const hlen = buf.readUInt32LE(8), header = buf.subarray(12, 12 + hlen), zip = buf.subarray(12 + hlen);
  const hf = fields(header);
  const signedData = hf.find((f) => f.num === 10000)?.data;
  const proof = hf.find((f) => f.num === 2)?.data;
  if (!signedData || !proof) throw new Error("CRX header is missing its signature");
  const pf = fields(proof), pubDer = pf.find((f) => f.num === 1).data, sig = pf.find((f) => f.num === 2).data;
  const id = [...createHash("sha256").update(pubDer).digest().subarray(0, 16)].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join("");
  const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32LE(signedData.length);
  const signed = Buffer.concat([Buffer.from("CRX3 SignedData\0", "latin1"), lenBuf, signedData, zip]);
  if (!verify("sha256", signed, createPublicKey({ key: pubDer, format: "der", type: "spki" }), sig)) throw new Error("signature does not verify");
  // Find manifest.json in the zip's central directory.
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = zip.readUInt32LE(eocd + 16); const count = zip.readUInt16LE(eocd + 10); const names = [];
  let manifest = null;
  for (let i = 0; i < count; i++) {
    const nlen = zip.readUInt16LE(p + 28), elen = zip.readUInt16LE(p + 30), clen = zip.readUInt16LE(p + 32);
    const name = zip.toString("utf8", p + 46, p + 46 + nlen), off = zip.readUInt32LE(p + 42), csize = zip.readUInt32LE(p + 20);
    names.push(name);
    if (name === "manifest.json") {
      const dataStart = off + 30 + zip.readUInt16LE(off + 26) + zip.readUInt16LE(off + 28);
      manifest = JSON.parse(inflateRawSync(zip.subarray(dataStart, dataStart + csize)).toString("utf8"));
    }
    p += 46 + nlen + elen + clen;
  }
  if (!manifest) throw new Error("manifest.json missing from the package");
  return { id, manifest, names };
}
let info;
try { info = checkCrx(crx); } catch (e) { die(`the built package failed its check: ${e.message}`); }
const expectedUpdateUrl = `${base}${prefix}/update.xml`;
if (info.id !== cfg.id) die(`the key gives extension ID ${info.id}, but the settings expect ${cfg.id}. Wrong key? Publishing it would install a second, different extension.`);
if (info.manifest.version !== version) die(`packed manifest says ${info.manifest.version}, expected ${version}`);
if (info.manifest.update_url !== expectedUpdateUrl) die(`packed update_url is ${info.manifest.update_url}, expected ${expectedUpdateUrl}`);
const srcFiles = fs.readdirSync(path.join(root, "extension")).filter((f) => !f.startsWith(".") && !f.endsWith("~"));
const missing = srcFiles.filter((f) => !info.names.includes(f));
if (missing.length) die(`files missing from the package: ${missing.join(", ")}`);
if (!newXml.includes(`appid='${cfg.id}'`) || !newXml.includes(`/${crxName}' version='${version}'`)) die("the new update.xml doesn't point at the new package");
step(`Package:       ${crxName}, ${(crx.length / 1024).toFixed(1)} KB, ${info.names.length} files, signed, ID ${info.id} ✓`);

const crxDest = path.join(dist, crxName);
if (fs.existsSync(crxDest) && !fs.readFileSync(crxDest).equals(crx)) {
  die(`${crxDest} already exists with different contents. A published version must never change; pick a higher version.`);
}

console.log(`\nupdate.xml will change:\n  - ${(/<updatecheck[^>]*>/.exec(liveXml) ?? ["(none)"])[0]}\n  + ${/<updatecheck[^>]*>/.exec(newXml)[0]}`);
console.log(`Files:\n  write   ${crxDest}\n  backup  ${updatePath} -> ${path.join(backupDir, `update.xml.bak-${liveVersion ?? "none"}`)}\n  replace ${updatePath}`);
if (repoVersion !== version) console.log(`  edit    extension/manifest.json: "version" ${repoVersion} -> ${version}${opts.commit ? " (and commit it)" : ""}`);

if (opts.dryRun) {
  console.log(`\nDry run finished. Everything checked out; run again without --dry-run to publish ${version}.`);
  process.exit(0);
}

if (!opts.yes) {
  if (!process.stdin.isTTY) die("not asking interactively; pass --yes to publish from a script.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question(`\nPublish ${version} to Chromebooks now? [y/N] `)).trim().toLowerCase();
  rl.close();
  if (ans !== "y" && ans !== "yes") { console.log("Stopped. Nothing was written."); process.exit(0); }
}

// ---- publish: .crx first, then update.xml by atomic rename ----
console.log("");
const atomicWrite = (dest, data) => { const t = `${dest}.tmp-${process.pid}`; fs.writeFileSync(t, data, { mode: 0o664 }); fs.renameSync(t, dest); };
atomicWrite(crxDest, crx);
step(`wrote ${crxDest}`);
if (liveXml) {
  fs.mkdirSync(backupDir, { recursive: true });
  const bak = path.join(backupDir, `update.xml.bak-${liveVersion ?? "unknown"}`);
  if (!fs.existsSync(bak)) fs.writeFileSync(bak, liveXml);
  step(`kept the old update.xml as ${bak}`);
}
atomicWrite(updatePath, newXml);
step(`update.xml now offers ${version}`);

if (repoVersion !== version) {
  fs.writeFileSync(manifestPath, manifestText.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`));
  step(`extension/manifest.json raised to ${version}`);
}
if (opts.commit) {
  try {
    execFileSync("git", ["add", "extension/manifest.json"], { cwd: root });
    execFileSync("git", ["commit", "-m", `Extension ${version}`, "--", "extension/manifest.json"], { cwd: root, stdio: "pipe" });
    step(`committed "Extension ${version}"`);
  } catch (e) { console.log(`  WARNING: commit failed (${String(e.stderr || e.message).trim()}); commit extension/manifest.json yourself.`); }
}

// ---- check what Chromebooks will see ----
if (opts.check) {
  try {
    const res = await fetch(`${expectedUpdateUrl}?release-check=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(15000) });
    const body = await res.text();
    if (res.ok && body.includes(`version='${version}'`)) step(`public ${expectedUpdateUrl} offers ${version} ✓`);
    else console.log(`  WARNING: ${expectedUpdateUrl} answered ${res.status} without ${version}. Is the host serving ${dist}? (A CDN may also be caching it.)`);
    const crxRes = await fetch(`${base}${prefix}/${crxName}`, { method: "HEAD", signal: AbortSignal.timeout(15000) });
    if (crxRes.ok) step(`public ${crxName} is downloadable ✓`);
    else console.log(`  WARNING: ${base}${prefix}/${crxName} answered ${crxRes.status}.`);
  } catch (e) { console.log(`  WARNING: couldn't reach ${base} to check (${e.message}). The files are in place; check by hand.`); }
}

console.log(`
Released ${version}. Chromebooks update on their next check (within a few hours), or right away from
chrome://extensions > Developer mode > Update. Settings > Chromebooks on the server shows who is still behind.${repoVersion !== version && !opts.commit ? `
Remember to commit extension/manifest.json (version ${version}).` : ""}`);
