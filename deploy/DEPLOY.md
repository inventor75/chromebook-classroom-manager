# Deploy to the Ubuntu server

Assumes HTTPS is provided in front of the app, for example a Cloudflare Tunnel, that serves your hostname
(this guide uses `classroom.example.org`) and forwards to http://localhost:3000. Replace it with your own.

This guide covers a first install. To update an existing install, replace only the code (`server/src`,
`server/public`, `extension`, `deploy`) and restart the service. Never overwrite or delete `server/.env`,
`server/*.db*`, `server/service-account.json` or `backups/`.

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
