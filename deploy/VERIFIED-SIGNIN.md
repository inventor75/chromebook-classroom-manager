> Hidden in the dashboard for now; not finished. The server code is still here.

# Verified student sign-in (optional)

By default the extension reports which student is signed in, and the server believes it. Anyone who has the student key
could claim to be somebody else. Verified sign-in closes that: the extension also shows the server a Google ID token for
the signed-in account, and the server asks Google whether the token is real, was issued to your school's own sign-in
client, and belongs to the same email address the extension claims.

It is optional and independent of everything else. Leave it **Off** and nothing changes.

Nothing is built into the extension: your client ID is entered in the server's Settings and the extension fetches it from
your server (`/api/extension-config`), so every school uses the same published extension.

## Modes (Settings → Chromebook security)
- **Off:** no checking (the default).
- **Warn:** the server checks and marks students as verified or not, but lets everybody connect. Use this first.
- **Required:** a Chromebook whose sign-in cannot be verified is turned away.

## One-time setup (all of it is on the Settings page)
1. **Google Cloud** (the same project as the teacher sign-in): APIs & Services → Credentials → Create credentials →
   **OAuth client ID** → type **Web application**. Under **Authorized redirect URIs** add
   `https://<extension-id>.chromiumapp.org/` (Settings shows the exact address with a Copy button). Copy the client ID.
2. **Google Admin console** (so students are never asked for permission): Security → Access and data control →
   API controls → **Manage Third-Party App Access** → Configure new app → search by that client ID → select the
   organizational units of your students → access: **Trusted**.
3. **Settings → Chromebook security:** paste the client ID, choose **Warn**, save. In the Chromebook health table a
   student shows "verified" once it works. When everyone is verified, switch to **Required**.

You can also do this during the first-run setup wizard. If you skip it there, nothing is lost: it can be set up later in
Settings.
