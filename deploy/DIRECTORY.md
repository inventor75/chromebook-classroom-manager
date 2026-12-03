# Google directory sync (read-only)

Pulls students and teachers from Google Admin org units. Nothing in Google is ever changed.

## 1. Google Cloud
1. In the same Cloud project as the sign-in client, enable the **Admin SDK API**.
2. IAM & Admin → Service Accounts → create one (e.g. `classroom-directory`). No roles needed.
3. Open it → Keys → Add key → JSON. Download the file.
4. On the service account's Details tab, copy its **Unique ID** (the numeric Client ID).

## 2. Google Admin console (super admin)
Security → Access and data control → API controls → **Domain-wide delegation** → Add new:
- Client ID: the numeric Unique ID from step 1.4
- OAuth scopes (comma separated):
  `https://www.googleapis.com/auth/admin.directory.user.readonly,https://www.googleapis.com/auth/admin.directory.orgunit.readonly`

## 3. Classroom Manager
Sign in as an admin → Settings → "Google directory sync" → **Connect to Google**:
1. **Upload key:** choose the JSON file from step 1.3. The server keeps it in its data folder
   (`data/google-service-account.json`, readable only by the server) and never shows it again. It also shows the
   service account's Client ID, which is the number Google Admin asks for in step 2.
2. **Google admin it acts as:** an admin account in your Google Workspace that may read users and org units (a super
   admin is simplest). Save.

No restart needed. Then delete the downloaded key from your computer: the server has its copy. Backups made by the
server don't include the key, so if you move servers, upload it again (or keep a copy somewhere safe).

Alternative for scripted installs: put the key file somewhere the server can read it and set
`GOOGLE_SERVICE_ACCOUNT_FILE=/path/to/key.json` and `DIRECTORY_ADMIN_EMAIL=you@yourschool.org` in `.env`. Settings
set this way show as read-only in the web page.

## 4. Use it
Sign in as an admin → "Google directory sync" → Load OUs → tick student OUs and teacher OUs → Save & sync now.
It then re-syncs automatically about once a day. Students who leave a selected OU (or are suspended) are marked inactive
and disappear from the picker, but existing classes keep them. Teachers are only ever added, never removed.
