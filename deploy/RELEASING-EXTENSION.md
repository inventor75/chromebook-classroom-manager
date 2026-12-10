# Publishing the extension for other schools (maintainers)

Schools that use the "published extension" option point Google Admin at an update address you control. That is a
position of trust: whoever holds the signing key and the host can change code running on student devices. Treat it
that way.

## The signing key
- One RSA key defines the extension ID forever. Generate it once (`tools/pack-extension.mjs` makes one if the file
  doesn't exist), keep it **out of the repository**, and keep at least two encrypted offline backups. If you lose it,
  every school has to switch to a new extension ID.
- For automated releases, store the PEM as the repository secret `EXTENSION_SIGNING_KEY`. Never print it in logs.
- If the key may have leaked, treat it as an incident: tell schools, ship a new key and ID, and have them switch.

## The host
Any HTTPS static host works (a small web server, object storage, a CDN). It must serve:
- `update.xml` (the file Chrome polls), and
- the `classroom-<version>.crx` files it points to.

Serve `.crx` as `application/x-chrome-extension` and `.xml` as `text/xml`, with `Cache-Control: no-cache` on
`update.xml` so new versions are seen promptly. Keep it separate from any school's Classroom server. Put the public
values in `server/extension-defaults.json` before you cut a release, so schools' Settings pages show them:
```json
{ "id": "<the 32-letter extension ID>", "updateUrl": "https://<your host>/<path>/update.xml" }
```

## Cutting a release with one command (your own host)
If you publish from the machine that holds the key and the folder your host serves, `tools/release-extension.mjs` does
steps 2 to 4 below and checks the result:

```
node tools/release-extension.mjs --dry-run      # build and check everything, write nothing
node tools/release-extension.mjs --commit       # publish the next patch version and commit the raised version
node tools/release-extension.mjs minor          # or: major, or an exact version like 1.2.3
```

It picks the next version (or the one already in `extension/manifest.json`, if you raised it yourself), refuses to
ship uncommitted extension code or a version that isn't newer than the published one, syntax-checks the scripts, signs
the package, then verifies the signature, that the extension ID matches the one you expect (a wrong key would install a
second extension), and the packaged manifest. It writes the `.crx` first and swaps `update.xml` in by rename, keeps the
old `update.xml` as a backup, and finally fetches the public `update.xml` to confirm the new version is being offered.

Its settings live **outside the repository** in `~/.config/classroom/extension-release.json` (or `--config <file>`):
```json
{ "url": "https://<your host>", "prefix": "", "key": "/path/outside/repo/key.pem",
  "dist": "/folder/your/host/serves", "id": "<the 32-letter extension ID>" }
```
No server restart is needed when the host serves that folder directly; Chromebooks pick up the new version on their
next update check.

## Cutting a release by hand
1. Finish and test the change. If the conversation between extension and server changed in a way an older side can't
   ignore, raise `PROTOCOL` in `extension/background.js` and `SERVER_PROTOCOL` in `server/src/protocol.ts`, and keep the
   server accepting the previous number (`MIN_EXTENSION_PROTOCOL`) for at least one release.
2. Raise `"version"` in `extension/manifest.json`.
3. Build: run the **Release extension** workflow (Actions tab), or locally
   `node tools/pack-extension.mjs --url https://<your host> --prefix "<path>" --key <key.pem> --out <dir>`.
   The workflow needs the repository secret `EXTENSION_SIGNING_KEY` and variables `EXTENSION_BASE_URL` and
   (optionally) `EXTENSION_PATH_PREFIX`, and uploads the two files as a build artifact. It does not publish them.
4. Upload `update.xml` and the new `.crx` to the host. Upload the `.crx` first, then `update.xml`, so nobody is pointed
   at a file that isn't there yet.
5. Check on one test Chromebook that it updates (`chrome://extensions` → Update) and still connects.

## Rolling back
Chrome only moves forward. To undo a bad release, publish a **new, higher** version containing the previous code.
Schools that pinned a version are unaffected until they move their pin.

## Keeping schools safe
- Keep old servers working: schools update their server on their own schedule, so never remove support for the
  previous protocol number in the same release that introduces a new one.
- Don't collect anything from update checks beyond what your host logs by default, and say so.
- Be clear in the README about what the extension can do, and keep the code open so schools can verify a release.
