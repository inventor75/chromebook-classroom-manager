# Install guide: the server and the setup wizard

This guide is for the school or district IT person who sets up Classroom Manager. You don't need to know the code.
If you can run a few commands on a Linux machine and you have (or can get) a Google Admin account, you can do this.

When you finish this guide you will have:
- the server running in Docker on a machine you control,
- an administrator account,
- an https address that Chromebooks can reach.

The next guide, [GOOGLE-ADMIN.md](GOOGLE-ADMIN.md), puts the extension on student Chromebooks.

Plan for about an hour the first time. Most of that is HTTPS and DNS, not the app itself.

> **About the notes marked "Check":** this is a first version of the guide. Places where we have not yet tested a step
> on a clean machine, or where an outside product (Docker, Cloudflare, Google) may have changed its screens, are marked
> **Check**. If a step doesn't match what you see, please open an issue so we can fix the guide.

---

## Before you start: a checklist

| You need | Why | Notes |
|---|---|---|
| A machine that stays on during the school day | Runs the server | Linux is easiest (Ubuntu 22.04 or 24.04 LTS). 2 GB of RAM and 2 processor cores are plenty for a school. See [SIZING.md](SIZING.md) for big districts. A virtual machine is fine. |
| Docker with the Compose plugin | Runs the server in a container | Installed in step 1. |
| A web address (domain name) you can add a record to | Chromebooks only connect over **https** | For example `classroom.yourschool.org`. You or whoever runs your school's DNS adds one record. |
| A way to give that address an https certificate | Same | Cloudflare Tunnel (easiest behind a firewall) or Caddy (needs ports 80 and 443 open). Both are built in. See step 5. |
| A Google Admin account that can manage Chrome settings | To install the extension later | Not needed for this guide, only for the next one. |
| 15 minutes of a teacher's time at the end | To test with real Chromebooks | Optional, but it catches problems early. |

Google Cloud is **not** needed. Google sign-in for teachers and the Google directory sync are optional add-ons you
can connect later from the Settings page.

### Decide one thing now: which https option?

- **Cloudflare Tunnel.** Choose this if the server sits behind a school firewall and you can't (or don't want to)
  open ports to the internet. The address's DNS has to be managed in Cloudflare (a free account is enough).
- **Caddy.** Choose this if the machine can be reached from the internet on ports 80 and 443 and you can point a DNS
  name at its public IP address. Caddy gets and renews a free certificate by itself.
- **Your own reverse proxy** (nginx, Traefik, a load balancer you already have). Choose this if your network team
  already runs one. Forward to port 3000 and allow WebSocket upgrades on `/ws/`.

> **Do Chromebooks need to reach the server from outside school?** Only if students take Chromebooks home and you want
> the controls to work there. If not, an address that only works inside the school network is fine, as long as it is
> still https with a certificate Chromebooks trust. Cloudflare Tunnel and Caddy both give you a public address.
> **Check:** we haven't written up the "inside the school network only" setup with your own certificate yet.

---

## Step 1: Install Docker

On Ubuntu, Docker's own guide is "Install Docker Engine on Ubuntu" (docs.docker.com). The short version uses Docker's
install script. Read it before you run it:

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
less get-docker.sh                # read it first
sudo sh get-docker.sh
sudo usermod -aG docker "$USER"   # lets you run docker without sudo
```

Log out and back in (so the group change takes effect), then check:

```bash
docker compose version            # should print v2.24 or newer
```

If it says `docker: 'compose' is not a docker command`, you have an old Docker. Install the current one with the
steps above.

## Step 2: Get Classroom Manager

```bash
sudo mkdir -p /opt/classroom && sudo chown "$USER" /opt/classroom
git clone https://github.com/inventor75/chromebook-classroom-manager.git /opt/classroom
cd /opt/classroom
```

`/opt/classroom` is only a suggestion. Everything the server keeps will be in the `data` folder inside it.

(If `git` is missing: `sudo apt install -y git`.)

## Step 3: Start the server

```bash
docker compose up -d --build
```

The first time, this builds the server and takes a few minutes. Later starts take seconds.

Check that it is running:

```bash
docker compose ps
```

You should see `classroom` with a status of `Up` and, after about 30 seconds, `(healthy)`.

> **Check:** `docker-compose.yml` also names a ready-made image on GitHub Container Registry. Until the project
> publishes tagged releases there, `--build` (as above) builds it on your machine instead, which always works.

## Step 4: Run the setup wizard

### 4a. Get the setup code

A new server has no accounts. So that a stranger who finds the page first can't take it over, the server prints a
one-time setup code in its log. Only someone who can run commands on the machine can see it.

```bash
docker compose logs classroom
```

Look for this box and write down the code (two groups of four characters):

```
=============================================
 FIRST-TIME SETUP
 Open the server's address in a browser and enter this setup code:

     ABCD-EFGH
=============================================
```

If there is no box, setup has already been done on this server. See [Troubleshooting](#troubleshooting).

### 4b. Open the wizard

From a computer on the same network, open `http://<the machine's IP address>:3000` in a browser. (You don't have
https yet; that's fine for the wizard.) You can find the IP address with `hostname -I`.

The wizard has five steps. Only the first two are required. Everything else can be changed later under **Settings**.

1. **Prove you run this server.** Type the setup code from 4a. After 10 wrong codes the wizard stops accepting
   them; restart the server (`docker compose restart classroom`) to get a new code.
2. **Create the administrator account.** Your email address, your name and a password of at least 8 characters.
   The email is only your sign-in name: it isn't checked and nothing is ever sent to it. This is the account that
   manages teachers and settings.
3. **About this server (optional).** Your school's name and the server's **https** address, for example
   `https://classroom.yourschool.org`. If you haven't set up https yet (step 5), leave the address empty and add it
   later under **Settings → Server**.
4. **Student security (optional).** Three extra protections. It's fine to skip all of them now:
   - *Verified Google sign-in* proves each student really is the Google account the Chromebook says. Needs a Google
     Cloud client ID. Guide: [deploy/VERIFIED-SIGNIN.md](../deploy/VERIFIED-SIGNIN.md).
   - *Give each Chromebook its own key* means a copied student key alone can't add a new Chromebook once you close
     registration.
   - *Check searches for concerning content* flags searches that match word lists (self-harm, violence). Talk to your
     school's leadership and counselors before turning this on, since someone has to act on the alerts.
5. **Add teachers (optional).** Email, name and a starting password for each teacher. Leave "must change" ticked if
   they should pick their own password the first time they sign in. You can add teachers later under **Users**.

Click **Finish setup**. You are now signed in as the administrator. The wizard never appears again on this server.

## Step 5: Give the server an https address

Chromebooks only install the extension and connect over https, so this step is required before the next guide. Pick
the option you chose in "Before you start".

Settings that go in a file are kept in `/opt/classroom/.env`. Create it from the example and keep it private:

```bash
cd /opt/classroom
cp .env.example .env
chmod 600 .env
nano .env
```

### Option A: Cloudflare Tunnel

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels** and create a tunnel (type *Cloudflared*).
   **Check:** Cloudflare renames these menus from time to time.
2. When it shows install commands, you only need the **token** (the long string after `--token`). Copy it.
3. Add a **public hostname** to the tunnel: the address you want (for example `classroom.yourschool.org`), service
   type **HTTP**, URL **`classroom:3000`**. (`classroom` is the server's name inside Docker, not a typo.)
4. In `.env`, add:
   ```
   TUNNEL_TOKEN=<the token>
   COMPOSE_PROFILES=tunnel
   ```
5. Start it:
   ```bash
   docker compose up -d
   ```

Cloudflare passes WebSocket connections through by default. **Check:** if Chromebooks show as connected and then drop
every few minutes, look for a WebSocket setting on the hostname in Cloudflare.

### Option B: Caddy

1. Add a DNS **A record** for your address (for example `classroom.yourschool.org`) pointing at the machine's public
   IP address. If the machine is behind a router or firewall, forward ports **80** and **443** to it.
2. In `.env`, add:
   ```
   DOMAIN=classroom.yourschool.org
   COMPOSE_PROFILES=caddy
   ```
3. Start it:
   ```bash
   docker compose up -d
   docker compose logs caddy        # look for "certificate obtained successfully"
   ```

### Option C: your own reverse proxy

Point it at `http://<this machine>:3000`. It must pass WebSocket upgrades on the path `/ws/` (for nginx:
`proxy_http_version 1.1`, plus the `Upgrade` and `Connection` headers), and should pass `X-Forwarded-Proto` so the
server knows visitors came in over https.

### Then, for every option

1. Open your https address in a browser. You should see the Classroom Manager sign-in page with a padlock in the
   address bar.
2. Check the health page: `https://<your address>/health` should show something like `{"ok":true,"students":0}`.
3. Sign in as the administrator, open **Settings → Server**, type the https address under **Public address**, and
   save. This is what builds the policy you will paste into Google Admin.
4. Open **Settings → Chromebooks**. If it shows an extension ID, an update address and a policy, you're ready for the
   next guide. If it says *"This server doesn't know where the extension is published yet"*, read the box below.

> **Where the extension comes from.** The project plans to host one signed copy of the extension that every school
> can install (you just point it at your own server). Until the project publishes that address, the Chromebooks page
> can't show an extension ID. You can either wait for it, or host your own copy: see
> [deploy/EXTENSION.md, option B](../deploy/EXTENSION.md#b-host-your-own-copy). If someone gives you an ID and update
> address, put them in `.env` as `EXTENSION_ID=` and `EXTENSION_UPDATE_URL=` and run `docker compose up -d`.

## Step 6: Before you move on

- [ ] `docker compose ps` shows `classroom` as `healthy`.
- [ ] The https address opens the sign-in page with a valid padlock, from **outside** the server (try a phone on
      mobile data if Chromebooks will be used off-site).
- [ ] **Settings → Server** has the https address saved.
- [ ] **Settings → Chromebooks** shows an extension ID, an update address and a policy.
- [ ] You've written down where the server is, how to reach it, and where the admin password is kept (your
      password manager), so someone else can look after it.

Next: [GOOGLE-ADMIN.md](GOOGLE-ADMIN.md).

---

## Looking after the server

The longer versions of these are in [deploy/DOCKER.md](../deploy/DOCKER.md).

**Where things are.** Everything the server keeps is in `/opt/classroom/data` (the database, daily backups, the
optional Google key). It belongs to the container's user, so use `sudo` to look inside.

**Backups.** The server backs itself up once a day into `data/backups/` and keeps 14 days. **Settings → Backups**
has a "Back up now" button and download links. Also copy backups somewhere other than this machine (your normal backup
tool, or download one now and then). Backups don't include the Google key file, if you uploaded one.

**Upgrading.**
```bash
cd /opt/classroom
git pull
docker compose up -d --build
```
The server copies its database before an upgrade changes it, and refuses to start on a database from a newer version,
so an upgrade can be undone by going back to the older version. Upgrade outside class time: a restart releases all
screen locks and website rules, and Chromebooks reconnect by themselves. **Check:** how long that takes (we
expect under a minute).

**Useful commands.**
```bash
docker compose ps                    # is it running and healthy?
docker compose logs -f classroom     # live log (Ctrl+C to stop watching)
docker compose restart classroom     # restart
docker compose down                  # stop (data/ is kept)
```

## Troubleshooting

**There's no setup code in the log.** Setup is already done (an administrator exists). Sign in with that account. If
nobody knows the password, add these to `.env` and run `docker compose up -d` to create a new administrator, then
remove them from `.env` again:
```
ADMIN_USERNAME=you@yourschool.org
ADMIN_NAME=Your Name
ADMIN_PASSWORD=a-long-new-password
```
Use an email that doesn't have an account yet: this only creates a new account and never changes an existing one.
Then sign in with it and reset the old administrator's password under **Users**.

**"That setup code is not right."** Type it in the form `XXXX-XXXX` (capitals or small letters both work). A new code
is made every time the server restarts, so if the log shows several, use the newest one.

**"Too many wrong setup codes."** Run `docker compose restart classroom` and get the new code from the log.

**The page won't open on port 3000.** Check `docker compose ps`. If another program uses port 3000, add `PORT=8080`
(or another free port) to `.env`, run `docker compose up -d` and use that port instead. Check the machine's firewall
(`sudo ufw status`) allows the port from your computer.

**The https address shows a Cloudflare error page (502 or 1033).** The tunnel can't reach the server. Check the
public hostname's service is `http://classroom:3000` and that both containers are running (`docker compose ps`).

**Caddy can't get a certificate.** The DNS record must point at this machine and ports 80 and 443 must be reachable
from the internet. `docker compose logs caddy` says which.

**"permission denied" on `data/`.** The container fixes the folder's owner when it starts. If `data/` is on a
network share that ignores file ownership, move it to a local disk.

**Still stuck?** Collect `docker compose logs classroom --tail 200` (remove anything private, such as student emails)
and open an issue on the project's GitHub page.
