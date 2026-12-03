# Roadmap

The order we build things in, and the decisions behind it. Tick items off as they land.
`PLAN.md` is the original Alpha 1 plan; this file replaces its "what's next" role.

## Goals
1. **Easy for any school to set up**: one Docker Compose file, then a web wizard. No hand-edited config files.
2. **Google is optional.** Local accounts work on their own; Google sign-in and Google directory sync are add-ons
   that can be connected later, from Settings.
3. **Private by design** (already true, stays true): screens are captured only while a teacher is watching a class
   the student belongs to, students see an indicator, frames are never stored.
4. **Documented and commented**: a new admin can set it up from the docs alone, and a new developer can read the code.

## Decisions (made with the project owner)
- **Accounts:** the first admin is created in the wizard with a username and password. The admin creates teachers
  (username and password). Admin and teacher accounts are separate roles.
- **Force password change:** a checkbox when creating a teacher or resetting a password: "make them change it at
  next login" or not. Some teachers prefer the admin to type the password for them.
- **Google sign-in:** optional, connected later in Settings (OAuth client ID and domain). Local accounts keep
  working next to it. A local account can be linked to a Google email.
- **Student identity:** the extension reads the signed-in Chromebook account's email and reports it when it
  connects. The server creates the student record automatically. We identify students by account, never by device,
  because students switch devices all the time. The email is self-reported (no Google Cloud needed); a verified
  version using a Google-signed token is an optional later upgrade.
- **Building classes, two ways, both from day one:**
  1. **Pick from seen students:** a teacher searches the students who have connected and adds them to a class,
     including adding a whole group at once (for example "all of 7th grade").
  2. **Google OU browser (optional):** an admin who connects the Google directory sync can browse OUs and add a
     whole OU to a class. Needs the Google Cloud service account, which stays optional.
  A third, optional source is a **per-OU label** set in the Google Admin extension policy (for example
  `{"group": "Grade 7"}`); the extension reports it with the email, so groups work without any Google Cloud setup.
- **CSV import:** later, not needed for the first release.
- **Packaging:** Docker image plus a compose file; the app generates and stores its own secrets in a data volume.
- **The repository stays free of school identifiers** (hostnames, domains, emails, IDs). Examples use placeholders.

## Phases

### Phase 0: Foundations
- [x] Automated tests (`node:test`) and a CI workflow (typecheck + tests on every push).
- [x] Database migrations with a schema version, so later phases can change tables safely.
- [x] Settings stored in the database, with environment variables as optional overrides.

### Phase 1: Accounts and sign-in
- [ ] Local accounts: username + password, hashed with scrypt; admin and teacher roles.
- [ ] "Must change password at next login" flag and the checkbox for it on create and reset.
- [ ] Login rate limiting and temporary lockout; admin can reset any teacher's password.
- [ ] Google sign-in becomes an optional provider; link a local account to a Google email.
- [ ] Existing installs migrate cleanly (current Google-only users keep working).

### Phase 2: Students and classes
- [ ] Students table filled automatically when the extension connects (email, first/last seen, optional group label).
- [ ] Teacher UI: search seen students, add to a class, add a whole group at once.
- [ ] Extension reports the optional `group` label from the managed policy.
- [ ] Optional Google directory sync and OU browser fit into the same model (admin enables it in Settings).
- [ ] Fallback prompt in the extension when Chrome has no signed-in email.

### Phase 3: First-run wizard and Settings
- [ ] Wizard: create admin, optionally add teachers, enter the public HTTPS address, finish. Locks itself afterwards.
- [ ] Settings page: connect Google sign-in later, connect directory sync later, manage accounts.

### Phase 4: Extension distribution inside the app
- [ ] The app creates and keeps the extension signing key in its data folder, and packs the CRX itself.
- [ ] Wizard/Settings shows the extension ID, update URL and the exact Google Admin policy to paste.
- [ ] Guidance for hiding `chrome://policy` from students so the shared key isn't visible.

### Phase 5: Docker
- [ ] Multi-stage `Dockerfile`: non-root user, single `/data` volume, healthcheck, small image.
- [ ] `docker-compose.yml`: one service, one volume; optional profile with a Cloudflare tunnel or Caddy for HTTPS.
- [ ] Backups run inside the app (replaces the systemd timer); restore documented.
- [ ] GitHub Action that builds and publishes the image; upgrading = pull the new image.
- [ ] Move the school server from systemd to Docker; keep `deploy/update.sh` working until then.

### Phase 6: Documentation
- [ ] Quick start (compose up, open the wizard).
- [ ] Google Admin guide: install the extension on a test OU, then roll out.
- [ ] Optional guides: Google sign-in, Google directory sync (Cloud setup, with screenshots).
- [ ] Upgrading, backups and restore, troubleshooting, privacy and legal notes.
- [ ] Verify every guide on a clean machine.

### Phase 7: Code comments
- [ ] One module at a time: what it does and why, after the refactors above so nothing is commented twice.

### Phase 8: Features and polish
- [ ] "End class" button, saved website lists, action log.
- [ ] UI refresh, logo and icons (16/48/128), store screenshots.
- [ ] Privacy policy page; optional Chrome Web Store listing.
- [ ] Verified student identity (Google token) and per-device tokens; CSV class-list import.

## Out of scope for now
Recording or storing screens, keystroke logging, anything that runs outside school-managed accounts.
