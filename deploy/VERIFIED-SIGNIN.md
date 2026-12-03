# Verified student sign-in (optional)

By default the extension reports which student is signed in, and the server believes it. Anyone who has the student key
could claim to be somebody else. Verified sign-in closes that: the extension also sends a Google sign-in token, and the
server asks Google whether the token is real, was issued to your school's own sign-in client, and belongs to the same
email address the extension claims.

It is optional and independent of everything else. Leave it **Off** and nothing changes.

## Modes (Settings → Chromebook security)
- **Off:** no checking (the default).
- **Warn:** the server checks and marks students as verified or not, but lets everybody connect. Use this first.
- **Required:** a Chromebook whose sign-in cannot be verified is turned away.

## One-time setup
1. **Google Cloud** (the same project as the teacher sign-in): APIs & Services → Credentials → Create credentials →
   **OAuth client ID** → Application type **Chrome extension** → Item ID: your extension's ID (Settings → Chromebook
   extension shows it). Copy the client ID (ends in `.apps.googleusercontent.com`).
2. **Google Admin console** (so students are not asked for permission): Security → Access and data control →
   API controls → **Manage Third-Party App Access** → Configure new app → search by that client ID → select the
   organizational units of your students → access: **Trusted**.
3. **Pack the extension with that client ID** (it is built into the extension):
   `node tools/pack-extension.mjs --url https://ext.example.org --prefix "" --key <key.pem> --oauth-client-id <ID> --out <dir>`
   then publish the files as usual. Chromebooks update by themselves.
4. **Settings → Chromebook security:** paste the client ID, choose **Warn**, save. Check the Chromebook health table: a
   student shows "verified" once their Chromebook has the new extension. When all are verified, switch to **Required**.

You can also do step 4 during the first-run setup wizard. If you skip it there, nothing is lost: it can be set up later
in Settings.
