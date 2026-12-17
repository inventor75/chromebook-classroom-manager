# Chromebook Classroom Manager

Open-source, self-hosted classroom management for Google-managed Chromebooks. Teachers can see
student screens, push a web page to the class, lock screens, and restrict which websites students
can visit during class. The server runs on hardware you control.

> **Status: beta (Beta 1, v1.0.0-beta.1).** Every planned core feature is in and it is being tested at one school.
> Expect some rough edges, and read the privacy section before pointing it at real students.

## Features

- **Teacher dashboard** (web): sign in with an email and password, or optionally with Google. Build and edit your
  own classes, see who is online. Students are discovered automatically when their Chromebook connects.
- **First-run setup wizard**: no config files to hand-edit to get started.
- **Live screen view**: thumbnails of the whole class; click a student to zoom. Only while a teacher
  is watching.
- **Push a URL** to every online student in a class.
- **Lock screens** with a message. Locks expire on their own.
- **Website rules** per class: allow-only or block lists, with automatic expiry. Students see a
  "not available right now" page for anything disallowed.
- **School web filter** (optional, off until an admin switches it on): always-on rules per organizational unit, Looser
  and Stricter groups, per-student exceptions with a reason and end date, an Always-blocked list, SafeSearch and YouTube
  restricted mode, closing common bypass tricks, and nightly-updated online category lists (UT1, HaGeZi,
  StevenBlack) picked per org unit or group. Managed on a Filters page that a *filter admin* account can use on
  its own. See [deploy/FILTER.md](deploy/FILTER.md).
- **Google Admin directory sync** (read-only): import students and teachers from the organizational
  units you choose. Teachers pick students from a searchable list instead of typing emails.
- **Join codes**: a teacher puts a code on the board; students type it into the extension's toolbar popup.
  A *student code* adds the student to the class. A *Chromebook code* ties that Chromebook to the class, so whoever
  uses it later shows up there (handy for classroom sets and carts). No device IDs to look up.
- **Class lists from a CSV**: every email address in the file is added.
- **Daily database backups**, made by the server itself, with 14-day retention and a download button.

## How it fits together

```
Teacher dashboard (web) --+
                          +-- Server (Node + SQLite) -- WebSocket + REST
Student extension --------+
        ^
Google Admin: force-install + policy
```

| Folder | What it is |
|---|---|
| `server/` | Node + TypeScript (Fastify, ws, SQLite). Also serves the dashboard from `server/public/`. |
| `extension/` | Chrome Manifest V3 extension for student devices. |
| `deploy/` | Setup guides, Docker helpers, and the older systemd files. |
| `Dockerfile`, `docker-compose.yml` | The container image and how to run it. |

Teacher accounts are an allowlist: nobody can sign in unless an admin created their account (or it was
imported from a directory OU you select). Google is optional: you can run entirely on local accounts and connect
Google later from the Settings page.

## Open source, and where the extension comes from

Everything here is MIT-licensed and open: the server, the dashboard and the Chromebook extension. You can read it,
change it, and run your own copy of all of it.

There are two ways to get the extension onto your Chromebooks:

1. **Use the published extension (easiest).** The maintainer hosts a signed build. In Google Admin you add it by its
   ID and update address (the Settings page shows both, plus the exact policy to paste), and you point it at *your*
   server with your own address and student key. Student data only ever goes to your server; the extension host only
   sees update checks.
2. **Host your own copy (full control).** Build and sign it yourself with `tools/pack-extension.mjs` and serve it
   from your own server or any static host. See [deploy/EXTENSION.md](deploy/EXTENSION.md). Choose this if you want
   to audit or modify the extension, or you don't want to depend on anyone else's update host.

Know what you are trusting with option 1: whoever controls the update address and the signing key controls the code
running on student devices. The code is open for inspection, and Google Admin lets you pin an extension to a specific
version so nothing changes without your say-so (see [deploy/EXTENSION.md](deploy/EXTENSION.md)).

## Privacy and safety

This software can show a teacher what is on a student's screen. Use it only on school-managed
devices and accounts, get sign-off from your school or district (for example FERPA, CIPA and COPPA
in the US), and tell students and families. By design:

- Screen capture only runs while a teacher is actively watching a class the student belongs to.
- Students see an on-screen notice while they are being watched.
- Screens are relayed live and are never stored.
- Locks and a teacher's website rules expire automatically, and release if a device loses the server. (The school
  web filter is different on purpose: it stays on, also offline.)
- The web filter's optional records (school-wide site counts with no names, and student searches) are off until an
  admin switches them on. Site counts are pruned automatically; searches are kept as long as an admin sets (forever by
  default), and schools must tell students and parents before recording them.
- A teacher can only watch, lock, or restrict their own classes.
- Checking what students send to AI chatbots (Safety alerts → AI chatbot prompts) is off until an admin turns it on,
  and **a school must tell students and parents before it does** that these messages are recorded, kept and may be
  shared with parents. Every message is then kept (forever by default; admins can set a shorter time) as a searchable
  AI chatbot history that only admins and counselors can read, and only admins can export (CSV, one student or
  everyone). Recorded searches work the same way. See [deploy/AI-PROMPTS.md](deploy/AI-PROMPTS.md).

### Extension permissions

The extension asks for broad permissions because the features need them: `<all_urls>` and `tabs`
(see and capture the current tab, and enforce website rules), `declarativeNetRequest` (block
sites), `identity` and `identity.email` (know which student is signed in), `storage`, and `alarms`. The web filter
adds `management` (find and switch off VPN or proxy extensions the school didn't install) and `proxy` (notice when
another extension takes over the proxy setting).
If you publish it to the Chrome Web Store, you will need to justify each one; a private listing
limited to your domain is the easiest route.

## Install (Docker)

```bash
git clone https://github.com/inventor75/chromebook-classroom-manager.git classroom
cd classroom
docker compose up -d --build
docker compose logs classroom     # prints the first-time setup code
```

Open `http://<this machine>:3000` and follow the setup wizard. Everything the server keeps lives in `./data`. For
HTTPS, upgrades, backups and restore, see [deploy/DOCKER.md](deploy/DOCKER.md).

## Quick start (development)

Requires Node 24 or newer (the version is pinned in `.nvmrc`).

```
cd server
npm install
cp .env.example .env     # then edit it
npm start
```

Open http://localhost:3000. On first start the server prints a setup code in its log; the wizard asks for it and then
creates your admin account. (Or set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` to create the first admin without
the wizard.) `DEV_LOGIN=true` enables a passwordless login for local development only; never use it on a real server.

To try the extension, open `chrome://extensions`, enable **Developer mode**, choose **Load
unpacked**, and select the `extension` folder. Its options page lets you set the server address,
the student key, and a test student email. On managed devices, Google Admin policy overrides the
options page, so students can't change it.

## Configuration

With Docker, set these in `.env` next to `docker-compose.yml` (see `.env.example`); otherwise in `server/.env` (see
`server/.env.example`). All are optional. Anything set here wins over the same setting saved from the web pages, and shows as read-only there.

| Variable | Purpose |
|---|---|
| `DATA_DIR` | The one folder where the server keeps everything: `classroom.db`, `backups/`, an optional `google-service-account.json`, an optional `extension-dist/` and `screenshots/` (teachers' screenshots of student screens). Defaults to the folder the server starts in. |
| `BACKUPS`, `BACKUP_KEEP_DAYS` | Daily backups are on by default and kept 14 days. `BACKUPS=off` turns them off. |
| `PORT` | The port to listen on (default 3000). |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_NAME` | Optional: create the first admin (an email address, a password and a name) without the wizard. |
| `ADMIN_EMAILS` | Optional: comma-separated admins who sign in with Google. |
| `GOOGLE_CLIENT_ID`, `ALLOWED_DOMAIN` | Optional: turn on Google sign-in (can also be done later in Settings). |
| `STUDENT_KEY` | Shared secret the extension sends. Made automatically if not set; must match the Google Admin policy. |
| `PUBLIC_URL`, `SCHOOL_NAME` | The https address of this server (used to build the policy shown in Settings), and your school's name. |
| `EXTENSION_ID`, `EXTENSION_UPDATE_URL` | Where the extension is published. Defaults come from `server/extension-defaults.json`. |
| `COOKIE_SECURE` | Normally leave unset: the sign-in cookie is https-only automatically for visits over https. `true`/`false` force it. |
| `DIRECTORY_ADMIN_EMAIL` | Optional: enable the Google directory sync (with the key saved as `google-service-account.json` in the data folder, or at `GOOGLE_SERVICE_ACCOUNT_FILE`). |

## Deploying

Start here if you're the school's IT person:

- [docs/INSTALL.md](docs/INSTALL.md): install the server with Docker and run the setup wizard, step by step.
- [docs/GOOGLE-ADMIN.md](docs/GOOGLE-ADMIN.md): force-install the extension from Google Admin, on a test group first.

Reference:

- `deploy/DOCKER.md`: install, HTTPS (Cloudflare Tunnel or Caddy), upgrades, backups and restore.
- `deploy/EXTENSION.md`: get the extension onto Chromebooks with Google Admin.
- `deploy/DIRECTORY.md`: set up the read-only Google directory sync.
- `deploy/DEPLOY.md`, `deploy/update.sh`, `deploy/*.service`: the older systemd install, kept for now.

In production you need HTTPS in front of the app and a Google Admin policy that force-installs the extension and
supplies its server address and key. Google sign-in is optional.

Never commit `.env`, the database, backups, or the Google service-account key. The `.gitignore`
excludes them.

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full plan. In short: local accounts with optional Google sign-in, students
discovered automatically, a first-run setup wizard, a Docker image, setup docs, then new features.

## License

MIT. See [LICENSE](LICENSE).
