# Running Classroom Manager with Docker

This is the recommended way to run the server. One container, one folder of data, and a setup wizard in the browser.

## What you need
- A Linux machine (or any machine with Docker) that stays on during the school day. 2 GB of RAM is plenty.
- Docker with the Compose plugin. On Ubuntu, follow Docker's guide ("Install Docker Engine on Ubuntu"), or:
  ```bash
  curl -fsSL https://get.docker.com -o get-docker.sh
  less get-docker.sh            # read it first
  sudo sh get-docker.sh
  docker compose version        # should print v2.24 or newer
  ```
- For Chromebooks and Google sign-in: an **https** address for the server. See [HTTPS](#https) below.

## Install
```bash
sudo mkdir -p /opt/classroom && sudo chown "$USER" /opt/classroom
git clone https://github.com/inventor75/chromebook-classroom-manager.git /opt/classroom
cd /opt/classroom
docker compose up -d --build       # first time: builds the image (a few minutes)
docker compose logs classroom      # shows the FIRST-TIME SETUP code
```
Open `http://<server address>:3000`, enter the setup code, and follow the wizard. It creates your admin account and
asks for the server's https address.

Everything the server keeps is in `/opt/classroom/data`:

| Path | What |
|---|---|
| `data/classroom.db` | the database (accounts, classes, students seen, settings, the student key) |
| `data/backups/` | daily backups, kept 14 days |
| `data/google-service-account.json` | optional: key for the Google directory sync ([DIRECTORY.md](DIRECTORY.md)) |
| `data/extension-dist/` | optional: your own extension build, served at `/ext/` ([EXTENSION.md](EXTENSION.md), option B) |
| `data/screenshots/` | screenshots teachers took of a student's screen, one folder per month; deleted after the days set in Settings → Screenshots (365 by default) |

The folder belongs to the container's user (id 1000) after the first start, so use `sudo` to look inside.

## Settings
Nothing has to be configured in files: the wizard and the Settings page cover it. If you prefer files, copy
`.env.example` to `.env` next to `docker-compose.yml`, edit it and run `docker compose up -d` again. A value in
`.env` wins over the web page (it shows read-only there). Keep `.env` private (`chmod 600 .env`).

## HTTPS
Chromebooks only install the extension and connect over https, and Google sign-in needs it too. Pick one:

**Cloudflare Tunnel (works behind school firewalls, no open ports).** In the Cloudflare dashboard (Zero Trust →
Networks → Tunnels) create a tunnel, add a public hostname (for example `classroom.yourschool.org`) whose service is
`http://classroom:3000`, and copy the tunnel token. Put `TUNNEL_TOKEN=<token>` in `.env`, then:
```bash
docker compose --profile tunnel up -d
```

**Caddy (automatic certificates).** Needs a DNS name pointing at this machine and ports 80 and 443 reachable from
the internet. Put `DOMAIN=classroom.yourschool.org` in `.env`, then:
```bash
docker compose --profile caddy up -d
```

**Your own reverse proxy** (nginx, Traefik, a load balancer): forward to port 3000 and allow WebSocket upgrades on
`/ws/`.

Then save the https address under Settings → Server, and if you use Google sign-in, add that address to the OAuth client's "Authorized JavaScript origins".
Always add `--profile tunnel` (or `caddy`) to later `up` commands, or put `COMPOSE_PROFILES=tunnel` in `.env`.

## Upgrading
```bash
cd /opt/classroom
git pull
docker compose up -d --build
```
(Once published images are available: `docker compose pull && docker compose up -d` instead.) The server makes a
copy of the database before any upgrade changes it (`data/classroom.db.before-v<N>-<time>.bak`), and refuses to
start on a database from a newer version, so going back to an older image never damages data.

## Backups
The server saves a checked copy of the database once a day in `data/backups/` and keeps 14 days of copies
(`BACKUP_KEEP_DAYS` changes that, `BACKUPS=off` turns it off). Settings → Backups has a "Back up now" button and
download links. Keep a copy somewhere other than this machine too: download one now and then, or copy
`data/backups/` with your usual backup tool. Backups don't contain login sessions (everyone signs in again after a
restore) and don't contain the Google key file or the `data/screenshots/` pictures, so copy those yourself.

## Restore a backup
```bash
cd /opt/classroom
docker compose stop classroom
sudo cp data/classroom.db data/classroom.db.replaced-$(date +%F)      # keep the current one, just in case
sudo cp data/backups/classroom-<date>.db data/classroom.db
sudo rm -f data/classroom.db-wal data/classroom.db-shm
docker compose start classroom
```
To move to a new machine: install as above, stop it, copy the whole `data/` folder over, start it.

## Useful commands
```bash
docker compose ps                    # running? healthy?
docker compose logs -f classroom     # live log
docker compose restart classroom
docker compose down                  # stop and remove the container (data/ is kept)
```
Restarting releases all screen locks and website rules on purpose; Chromebooks reconnect by themselves.

## Troubleshooting
- **No setup code in the log:** setup is already done (an admin exists). Sign in, or create a new admin with
  `ADMIN_USERNAME`/`ADMIN_PASSWORD`/`ADMIN_NAME` in `.env` and `docker compose up -d`.
- **Port 3000 is taken:** set `PORT=8080` (or another free port) in `.env`.
- **"permission denied" on data/:** the container fixes the folder's owner when it starts; check that `data/` isn't
  on a filesystem that ignores ownership (some network shares).
- **Chromebooks don't connect:** the extension policy's `serverUrl` must be `wss://` + your https address, and the
  `studentKey` must match Settings → Server.
