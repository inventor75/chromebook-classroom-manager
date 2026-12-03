# Deploy to an Ubuntu server without Docker (legacy)

> **Use [DOCKER.md](DOCKER.md) instead.** This systemd setup is kept for existing installs and will be removed in a
> later release. Since the server now backs itself up and keeps its data in one folder (`DATA_DIR`), the separate
> backup timer below is no longer needed.

Assumes HTTPS is provided in front of the app, for example a Cloudflare Tunnel, that serves your hostname
(this guide uses `classroom.example.org`) and forwards to http://localhost:3000. Replace it with your own.

This guide covers a first install. To update an existing install, use the updater (next section).
Never overwrite or delete `server/.env`, `server/*.db*`, `server/service-account.json` or `backups/`.

## Updating an existing install

`deploy/update.sh` pulls the latest code from GitHub, backs up the database first, installs dependencies if
they changed, type-checks, restarts the service, and waits for `/health`. If anything fails it restores the
previous version automatically. It never touches `.env`, the database, the Google key or `backups/`.

First time on a server that was installed by hand (not from git). Download the script, read it, then run it:
```bash
curl -fsSL https://raw.githubusercontent.com/inventor75/chromebook-classroom-manager/main/deploy/update.sh -o /tmp/update.sh
less /tmp/update.sh
sudo bash /tmp/update.sh --check     # shows which files differ from GitHub; changes nothing
sudo bash /tmp/update.sh             # saves a copy of the current code, asks to confirm, then connects to GitHub
```
After that, every update is:
```bash
sudo /opt/classroom/deploy/update.sh --check     # optional: see what's coming
sudo /opt/classroom/deploy/update.sh
sudo /opt/classroom/deploy/update.sh --rollback  # undo the last update
```
The updater needs `git`, `curl` and Node 22.13+. It prints a note when the student extension changed:
Chromebooks get extension updates separately, see [EXTENSION.md](EXTENSION.md) (self-hosted install from this server).

## 1. Package on your PC (PowerShell)
```powershell
tar --exclude=node_modules --exclude=.env --exclude="*.db*" -czf "$env:TEMP\classroom.tgz" -C "C:\path\to\chromebook-classroom-manager" server extension deploy PLAN.md
scp "$env:TEMP\classroom.tgz" YOUR_USER@SERVER_IP:/tmp/
```

## 2. On the server
```bash
node -v        # need 22.13 or newer. If older:
# curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs

sudo useradd --system --home /opt/classroom --shell /usr/sbin/nologin classroom
sudo mkdir -p /opt/classroom
sudo tar -xzf /tmp/classroom.tgz -C /opt/classroom
sudo chown -R classroom:classroom /opt/classroom
cd /opt/classroom/server && sudo -u classroom npm install
```

## 3. Config
```bash
sudo -u classroom cp /opt/classroom/server/.env.example /opt/classroom/server/.env
sudo -u classroom nano /opt/classroom/server/.env
sudo chmod 600 /opt/classroom/server/.env
```
Set: ADMIN_EMAILS, ALLOWED_DOMAIN, GOOGLE_CLIENT_ID, a long random STUDENT_KEY, and COOKIE_SECURE=true.

## 4. Run as a service
```bash
sudo cp /opt/classroom/deploy/classroom.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now classroom
systemctl status classroom
curl http://localhost:3000/health
```
Logs: `journalctl -u classroom -f`

## 5. Google Cloud
Add `https://classroom.example.org` to the OAuth client's Authorized JavaScript origins.

## 6. Check
Open https://classroom.example.org and sign in. Backups: copy /opt/classroom/server/classroom.db* regularly.
