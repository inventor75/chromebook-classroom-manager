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

## 3. Server
```bash
sudo install -o classroom -g classroom -m 600 ~/service-account.json /opt/classroom/server/service-account.json
sudo -u classroom nano /opt/classroom/server/.env
```
Add to `.env`:
```
GOOGLE_SERVICE_ACCOUNT_FILE=/opt/classroom/server/service-account.json
# Super admin the service account acts as (defaults to the first ADMIN_EMAILS entry)
DIRECTORY_ADMIN_EMAIL=you@yourschool.org
```
```bash
sudo systemctl restart classroom
```

## 4. Use it
Sign in as an admin → "Google directory sync" → Load OUs → tick student OUs and teacher OUs → Save & sync now.
It then re-syncs automatically about once a day. Students who leave a selected OU (or are suspended) are marked inactive
and disappear from the picker, but existing classes keep them. Teachers are only ever added, never removed.
