# Getting the extension onto student Chromebooks

The Chrome extension is open source (MIT), like the rest of this project. There are two ways to install it. Either
way, Google Admin force-installs it and each school's policy tells it which server to talk to. Student data only goes
to **your** server.

|  | A. Use the published extension | B. Host your own copy |
|---|---|---|
| Effort | Lowest: paste an ID, an address and a policy | More: build, sign and host it yourself |
| Who hosts the files | The project maintainer | You (your server, or any HTTPS static host) |
| Updates | Arrive automatically (you can pin a version) | When you publish a new build |
| Depends on someone else | Yes, for installs and updates | No |
| Audit / modify the code | You can read it; you can't change the published build | Yes, fully |

## A. Use the published extension

Open **Settings → Chromebook extension** in your Classroom Manager. It shows the extension ID, the update address and
the exact policy to paste, built from your server's address and student key. The steps, in Google Admin
(use a small test OU first):

1. **Devices → Chrome → Apps & extensions → Users & browsers**, pick the organizational unit.
2. Click the yellow **+** → **Add Chrome app or extension by ID** → **From a custom URL**. Paste the ID and the update
   address, then save.
3. Set the installation policy to **Force install**.
4. Open the extension's settings → **Policy for extensions** and paste the policy:
   ```json
   {"serverUrl": {"Value": "wss://classroom.example.org"}, "studentKey": {"Value": "<your student key>"}}
   ```
   Optional extras in the same JSON: `"group": {"Value": "Grade 7"}` (a label for everyone in that OU, so teachers can
   add the whole group to a class), and `"askForEmail": {"Value": true}` (for schools whose Chromebooks aren't signed
   in to Google accounts: the student is asked to type their school email once).
5. On a Chromebook signed in as a student in that OU, open `chrome://policy` and click **Reload policies**, then check
   `chrome://extensions`. It can take a few minutes. When it connects, the student shows up in your class picker.

### Trust, updates and pinning

By installing someone else's build you trust whoever controls its update address and signing key: the extension can
see tabs and capture the screen of the student it runs on. The source is in this repository so you can read exactly what
a release does. If you don't want changes to arrive without your approval, Google Admin can pin an extension to a
specific version (see Google's help article "Pin Chrome app or extension updates"); you then move the pin when you have
reviewed a new release. Extensions and servers update independently, so releases keep older and newer versions
compatible (see `server/src/protocol.ts`).

### Join codes: pin the icon, and how Chromebooks are identified
Students join a class by clicking the extension's icon and typing the code the teacher shows. In Google Admin, set the
extension to **Pin to browser toolbar** (Apps & extensions → the extension → "Pin to browser toolbar") so students
don't have to find it under the puzzle piece.

A *Chromebook code* ties the Chromebook itself to a class (from extension 0.8.0). The extension reads the Chromebook's
Google Admin device ID, serial number, asset ID and location with the `enterprise.deviceAttributes` permission. Chrome
only answers when the extension is force-installed by policy, the Chromebook is enrolled in your domain, and the
signed-in student belongs to that same domain. Anywhere else (a personal Chromebook, a guest), a Chromebook code is
refused with a message; student codes still work. The asset ID or location from Google Admin is used as the
Chromebook's name until a teacher renames it (for example "Seat 12").

### Hide the policy page from students

The policy contains your student key, and students can normally open `chrome://policy`. In Google Admin, block that page
for student OUs with a URL blocklist entry (Devices → Chrome → Settings → Users & browsers → URL blocking), then check on
a test Chromebook that it really is blocked. If the key ever leaks, make a new one under Settings and update the policy.

## B. Host your own copy

Use this if you want to audit or modify the extension, or not depend on anyone else's update host.

### Pack and publish
On a PC with Node 22.2+, from the repo folder. Keep the signing key **outside** the repo:
```powershell
node tools/pack-extension.mjs --url https://classroom.example.org --key C:\Users\you\classroom-extension-key.pem
```
- The first run creates the key. **Back it up** (password manager or USB). The extension ID comes from it; a new key
  means a new ID and you would have to redo the Google Admin entry.
- It writes `extension-dist/classroom-<version>.crx` and `extension-dist/update.xml` and prints the extension ID.
- Serve those two files over HTTPS. The simplest way is your own Classroom server, which serves a folder called
  `extension-dist/` next to the install at `/ext/`:
  ```bash
  sudo -u classroom mkdir -p /opt/classroom/extension-dist
  sudo cp classroom-*.crx update.xml /opt/classroom/extension-dist/ && sudo chown -R classroom: /opt/classroom/extension-dist
  sudo systemctl restart classroom      # needed only the first time, so the folder is picked up
  ```
  Any static web host also works: pass `--prefix ""` (or another path) so the addresses in `update.xml` match where
  you put the files. Check `https://your-host/ext/update.xml` opens in a browser.
- Then follow steps 1-5 above using your own ID and `update.xml` address.

### Releasing an update
1. Raise `"version"` in `extension/manifest.json` (Chrome only updates when the number goes up).
2. Re-run the pack command with the **same key** and replace the two files. Chromebooks pick it up within a few hours,
   or at restart.

Maintainers who publish the extension for other schools: see [RELEASING-EXTENSION.md](RELEASING-EXTENSION.md).

## Troubleshooting
- Not installing: `chrome://policy` should list an `ExtensionInstallForcelist` entry. `chrome://extensions` may show
  "package is invalid" (re-pack with the same key) or "could not be downloaded" (check the address from outside the
  school network).
- A different ID than before: the signing key changed. Restore the original key.
- Installed but not connecting: check the policy has `serverUrl` (starting `wss://`) and the right `studentKey`, and
  that the server's `/health` is reachable from the Chromebook.
