#!/usr/bin/env node
// Packs ./extension into a signed .crx (CRX3) plus the update.xml that Chrome polls, for installing from
// your own server instead of the Chrome Web Store. No dependencies (Node 22.2+).
//
//   node tools/pack-extension.mjs --url https://classroom.example.org --key ../classroom-extension-key.pem
//
// --url   public https address of your server (the files are served at <url>/ext/)
// --key   your private signing key (PEM). Created on first run if it doesn't exist.
//         KEEP IT SAFE AND OUT OF GIT: the extension ID is derived from it. Lose it or change it and every
//         Chromebook sees a brand-new, different extension.
// --prefix path on that address where the files are served. Default /ext, which is what the Classroom server uses
//         when it hosts the files itself. Use --prefix "" when you publish them at the root of your own static host.
// --out   output folder (default ./extension-dist). Copy its contents to <install>/extension-dist/ on the server.
// --version  pack under this version instead of the one in extension/manifest.json (the repo file is not changed).
//         Used by tools/release-extension.mjs so a dry run can build the next version without touching the repo.
//
// The packaged copy gets an update_url pointing at --url; the manifest in the repo is left untouched.
//
// Where the output goes: the server serves <data folder>/extension-dist/ at /ext/ (server/src/index.ts, paths.ts),
// and Google Admin installs the extension from <url>/ext/update.xml (with the default --prefix). Also run by .github/workflows/release-extension.yml.
// Full steps: deploy/RELEASING-EXTENSION.md and deploy/EXTENSION.md. Raise "version" in extension/manifest.json before
// packing, or Chromebooks won't take the update.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
const die = (m) => { console.error("ERROR: " + m); process.exit(1); };

if (!args.url || !args.key) die("usage: node tools/pack-extension.mjs --url https://your-server --key path/to/key.pem [--out dir]");
const base = args.url.replace(/\/+$/, "");
if (!/^https:\/\//.test(base)) die("--url must start with https:// (Chrome requires HTTPS for self-hosted extensions)");
const prefix = (args.prefix ?? "/ext").replace(/\/+$/, "");
const outDir = path.resolve(args.out ?? path.join(root, "extension-dist"));
const keyPath = path.resolve(args.key);
if (path.relative(root, keyPath) && !path.relative(root, keyPath).startsWith("..")) die("keep the key OUTSIDE the repository folder.");

// ---- key ----
let privateKey;
if (fs.existsSync(keyPath)) {
  privateKey = createPrivateKey(fs.readFileSync(keyPath));
} else {
  const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
  fs.writeFileSync(keyPath, kp.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  privateKey = kp.privateKey;
  console.log(`Created a new signing key: ${keyPath}\n  BACK THIS UP (password manager / USB). The extension ID depends on it.\n`);
}
const pubDer = createPublicKey(privateKey).export({ type: "spki", format: "der" });
const crxId = createHash("sha256").update(pubDer).digest().subarray(0, 16);
const extId = [...crxId].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join("");

// ---- collect files (manifest gets update_url) ----
const extDir = path.join(root, "extension");
const files = [];
(function walk(dir, rel = "") {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith(".") || e.name.endsWith("~")) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r);
    else files.push({ name: r, data: fs.readFileSync(path.join(dir, e.name)) });
  }
})(extDir);
const mf = files.find((f) => f.name === "manifest.json");
if (!mf) die("extension/manifest.json not found");
const manifest = JSON.parse(mf.data.toString("utf8"));
manifest.update_url = `${base}${prefix}/update.xml`;
if (args.version !== undefined) {
  if (!/^\d+(\.\d+){0,3}$/.test(args.version)) die("--version must look like 1.2.3");
  manifest.version = args.version;
}
mf.data = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
const version = manifest.version;

// ---- zip ----
function makeZip(entries) {
  const parts = [], central = [];
  let offset = 0;
  const dosTime = 0, dosDate = (45 << 9) | (1 << 5) | 1; // fixed date => reproducible output
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    parts.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
const zip = makeZip(files);

// ---- CRX3 ----
const varint = (n) => { const b = []; while (n > 127) { b.push((n & 127) | 128); n = Math.floor(n / 128); } b.push(n); return Buffer.from(b); };
const field = (num, buf) => Buffer.concat([varint(num * 8 + 2), varint(buf.length), buf]); // length-delimited
const signedData = field(1, crxId);                                  // SignedData { crx_id }
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const toSign = Buffer.concat([Buffer.from("CRX3 SignedData\0", "latin1"), u32(signedData.length), signedData, zip]);
const signature = sign("sha256", toSign, privateKey);                // RSASSA-PKCS1-v1_5 + SHA-256
const proof = Buffer.concat([field(1, pubDer), field(2, signature)]); // AsymmetricKeyProof
const header = Buffer.concat([field(2, proof), field(10000, signedData)]);
const crx = Buffer.concat([Buffer.from("Cr24"), u32(3), u32(header.length), header, zip]);

// ---- write ----
fs.mkdirSync(outDir, { recursive: true });
const crxName = `classroom-${version}.crx`;
fs.writeFileSync(path.join(outDir, crxName), crx);
fs.writeFileSync(path.join(outDir, "update.xml"),
`<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${extId}'>
    <updatecheck codebase='${base}${prefix}/${crxName}' version='${version}' />
  </app>
</gupdate>
`);

console.log(`Packed version ${version}
  Extension ID : ${extId}
  Files        : ${path.join(outDir, crxName)}
                 ${path.join(outDir, "update.xml")}

Next:
  1. Copy both files into  <install>/extension-dist/  on the server (e.g. /opt/classroom/extension-dist/) and restart the service once.
  2. Check  ${base}${prefix}/update.xml  opens in a browser.
  3. Google Admin: Devices > Chrome > Apps & extensions > Users & browsers > pick the test OU >
     (+) Add from custom URL: ID ${extId}, URL ${base}${prefix}/update.xml, then Force install.
  4. Set the policy: {"serverUrl": {"Value": "wss://<your-host>"}, "studentKey": {"Value": "<key>"}}
`);
