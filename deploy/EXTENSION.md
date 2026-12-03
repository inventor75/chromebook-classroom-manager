# Installing the student extension from your own server (no Chrome Web Store)

Google Admin can force-install an extension from any HTTPS address. This server already hosts the files at
`/ext/` once you put them in `extension-dist/`. Nothing is published publicly under a store listing; the files
are reachable by URL, contain no secrets, and only machines you point at them will install the extension.

## One-time: pack and publish
On your PC (Node 22.2+), from the repo folder. Keep the key **outside** the repo:
```powershell
node tools/pack-extension.mjs --url https://classroom.example.org --key C:\Users\you\classroom-extension-key.pem
```
- First run creates the key. **Back it up** (password manager or USB). The extension ID comes from it; a new
  key means a new ID and you would have to redo the Admin policy.
- It writes `extension-dist/classroom-<version>.crx` and `extension-dist/update.xml` and prints the extension ID.
- Copy both files to the server:
  ```powershell
  scp extension-dist/* YOUR_USER@SERVER:/tmp/
  ```
  ```bash
  sudo -u classroom mkdir -p /opt/classroom/extension-dist
  sudo cp /tmp/classroom-*.crx /tmp/update.xml /opt/classroom/extension-dist/ && sudo chown -R classroom: /opt/classroom/extension-dist
  sudo systemctl restart classroom      # needed only the first time, so the folder is picked up
  ```
- Check `https://classroom.example.org/ext/update.xml` opens in a browser.

## Google Admin (use a small test OU first)
1. Admin console > Devices > Chrome > Apps & extensions > **Users & browsers**, select the test OU.
2. Add (+) > **Add Chrome app or extension by ID** > choose **From a custom URL**; enter the ID the script printed and
   `https://classroom.example.org/ext/update.xml`.
3. Set the installation policy to **Force install**. Leave "pin to toolbar" as you like.
4. Open the extension's settings > **Policy for extensions**:
   ```json
   {"serverUrl": {"Value": "wss://classroom.example.org"}, "studentKey": {"Value": "<STUDENT_KEY from .env>"}}
   ```
5. Save. On a test Chromebook (signed in as a student in that OU), run `chrome://policy` > Reload policies, then
   check `chrome://extensions`. Policy can take a few minutes; a restart speeds it up.

## Releasing an update
1. Bump `"version"` in `extension/manifest.json` (Chrome only updates when the number goes up).
2. Re-run the pack command with the **same key**, copy the new files into `/opt/classroom/extension-dist/`
   (replace `update.xml`). No service restart is needed. Chromebooks pick it up within a few hours, or at restart.

## Troubleshooting
- Not installing: `chrome://policy` shows the `ExtensionInstallForcelist` entry? `chrome://extensions` may show an
  error such as "package is invalid" (re-pack with the same key) or "could not be downloaded" (check the URL from
  outside the school network, and that the Cloudflare tunnel passes `/ext/*`).
- Different ID than before: the key changed. Restore the original key.
- This is separate from a future Web Store listing. That would have a different ID, so the Admin entry changes then.
