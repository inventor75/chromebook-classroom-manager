# Roadmap

The order we build things in, and the decisions behind it. Tick items off as they land.
`PLAN.md` is the original Alpha 1 plan; this file replaces its "what's next" role.

## Releases
- **Beta 1** (`v1.0.0-beta.1`).
- **Beta 2** (`v1.0.0-beta.2`, 2026-12-16): Lock in Chromebooks for shared carts, filter first-visit gap closed with
  shared answers, recommended starting setup and a last-24-hours card, Local AI for the safety check, admin watch
  only, counselor role and Alerts page, AI chatbot prompts check (off by default, needs notice to students and
  parents first), alert emails, extension 0.23.0. Play sound and Verified Google sign-in are hidden for now.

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
- [x] Local accounts: username + password, hashed with scrypt; admin and teacher roles.
- [x] "Must change password at next login" flag and the checkbox for it on create and reset.
- [x] Login rate limiting and temporary lockout; admin can reset any teacher's password.
- [x] Google sign-in becomes an optional provider; link a local account to a Google email.
- [x] Existing installs migrate cleanly (current Google-only users keep working).

### Phase 2: Students and classes
- [x] Students table filled automatically when the extension connects (email, first/last seen, optional group label).
- [x] Teacher UI: search seen students, add to a class, add a whole group at once.
- [x] Extension reports the optional `group` label from the managed policy.
- [x] Optional Google directory sync and OU browser fit into the same model (admin enables it in Settings).
- [x] Fallback prompt in the extension when Chrome has no signed-in email.

### Phase 3: First-run wizard and Settings
- [x] Wizard: create admin, optionally add teachers, enter the public HTTPS address, finish. Locked by a one-time setup code from the server log, and disabled forever once an admin exists.
- [x] Settings page: server address, school name, student key (view / make a new one), accounts, and connecting Google sign-in later.
- [x] Connect Google directory sync from the Settings page (upload the service-account key in the browser, set the admin email; no restart).
- [ ] Network settings area (admin): view and change the listening port and similar options, with checks that they are sensible and safe. Needs care in Docker, where the container port and the published port are different things, and a restart is required after a change.

### Phase 4: Extension distribution (centrally hosted)
Decision: the project maintainer hosts the signed extension once (and later can also publish it in the Chrome Web Store).
Schools do NOT run their own copy: in Google Admin they force-install it by ID from the maintainer's update address, then
set their own server address and student key in the policy. The school's server never serves or builds the extension, so
the Docker image stays a single small container. Self-hosting stays possible for schools that want to audit and package it themselves.
- [x] Wizard/Settings shows the extension ID, the update address, and the exact policy JSON to paste (server address + student key + optional group).
- [x] Defaults for the extension ID and update address are configurable (EXTENSION_ID, EXTENSION_UPDATE_URL) so a fork or a self-hosting school can point elsewhere.
- [x] Release process: build and sign the extension in CI (key kept as a secret), publish update.xml + .crx to the hosting location; the key never lives in the repo.
- [x] Protocol version handshake: extensions update on their own, so the server must keep accepting the previous extension version and the extension must ignore commands it doesn't know. Add and test this before the first public release.
- [x] Docs: how schools can pin an extension version in Google Admin if they don't want automatic updates.
- [x] Keep tools/pack-extension.mjs and deploy/EXTENSION.md for self-hosting schools.
- [x] Guidance for hiding chrome://policy from students so the shared key isn't visible.
- [ ] Later: Chrome Web Store listing under the same central model (different extension ID).

### Phase 5: Docker
Prep (done before the Dockerfile):
- [x] `@fastify/static` upgraded to v11 (security fixes).
- [x] One Node version: 24 LTS (`engines`, `.nvmrc`, CI).
- [x] Everything the server keeps lives in one data folder (`DATA_DIR`): database, backups, Google key, extension files.
- [x] Backups run inside the app (replaces the systemd timer).

Docker:
- [x] Multi-stage `Dockerfile`: non-root user, single `/data` volume, healthcheck, clean shutdown.
- [x] `docker-compose.yml`: one service, one folder; optional `tunnel` (Cloudflare) or `caddy` profile for HTTPS.
- [x] Restore from a backup documented (deploy/DOCKER.md).
- [x] GitHub Action that builds and publishes the image (amd64 + arm64) on version tags; CI runs the container and
      checks it. Make the GHCR package public after the first publish.
- [ ] Test on the school's Ubuntu machine: install, wizard, tunnel, extension policy, a real class.
- [ ] Rebuild the school server on Docker (fresh install; the old systemd server is retired). Then remove the
      systemd files and `deploy/update.sh`.

### Phase 5b: Security hardening (right after Docker)
- [x] Close a teacher's live dashboard connection when their account is removed, their password changes or they
      sign out elsewhere (today it keeps working until they reload).
- [x] Security headers on the dashboard (`@fastify/helmet`: no framing by other sites, content security policy).
- [x] Session cookie `Secure` automatically for visits over https (directly or via a proxy); `COOKIE_SECURE` forces it.
- [ ] Sign-in rate limit per network address too (needs the real client address behind Cloudflare/Caddy: trust proxy). (Set aside until the planned features land.)
- [ ] Tell teachers in the UI that a server restart releases locks and website rules (by design). (Set aside until the planned features land.)
- [ ] Reminder: anyone with the student key can claim any student email until verified identity (Phase 8) lands.

### Phase 6: Documentation
- [ ] Quick start (compose up, open the wizard).
- [ ] Google Admin guide: install the extension on a test OU, then roll out.
- [ ] Optional guides: Google sign-in, Google directory sync (Cloud setup, with screenshots).
- [ ] Upgrading, backups and restore, troubleshooting, privacy and legal notes.
- [ ] **In-app setup help pages.** Static HTML pages served by the server (not inside the dashboard screens), one per
      setup task, each walking through exactly where every setting is, step by step with screenshots: Google Admin
      extension install and policy (update URL, serverUrl, student key), Google sign-in (OAuth client), Google
      directory sync and domain verification, network/DNS. The Settings sections link to them ("How do I set this
      up?") so no admin is left guessing.
- [ ] Verify every guide on a clean machine.

### Phase 7: Code comments
- [ ] One module at a time: what it does and why, after the refactors above so nothing is commented twice.

### Phase 8: Features and polish
- [x] "End class" button, activity log (Settings), act on selected students, pop-up messages to students.
- [x] Extension 0.7.0: every open tab listed in the zoom view, close tabs (one, or all web tabs), alerts when a
      student reaches a blocked site. Admin area split into Users and Settings.
- [x] Join codes (extension 0.8.0): a student code adds the student; a Chromebook code ties that Chromebook to the
      class (device ID from `chrome.enterprise.deviceAttributes`), so whoever uses it shows up there. A Chromebook can
      be in several classes. Class lists from a CSV file.
- [x] **Students request a blocked site** (asked for 2026-12-04, built 2026-12-08, extension 0.15.0): "Ask to unblock"
      on the block page with a reason. In class it goes to the teacher (yes for the student, yes for the whole class,
      or no; a yes lasts until the class ends). After a yes for a site the school filter blocks, the teacher can pass
      it on to the admins. Out of class, or unanswered when class ends, it goes to the admins' queue (Filters →
      Unblock requests): allow for the whole school, for that student only, or deny, one at a time. The student is
      told the answer. Always-blocked sites can't be requested.
- [x] Teachers' "Check a site" (asked for 2026-12-08): before class, see where the school filter blocks a site (school
      default, org units, groups, and which students in one of their classes), without private group names or reasons.
- [ ] Unblock requests: a teacher's yes as a permanent addition to a mode; email or push alerts for the admin queue.
- [x] Safety alerts: imported word lists (asked for 2026-12-08, extension 0.16.0). Admins add lists from a web
      address (downloaded again nightly) or a pasted/uploaded file, each under a list heading; up to 5,000 words a heading.
- [x] Safety alerts: AI check of recorded searches every 15 minutes (2026-12-15, admin only, off until an API key is
      added; uses an online moderation API).
- [x] Safety alerts: a local AI that reads searches for meaning instead of exact words (2026-12-16): the AI check can
      use Ollama or any OpenAI-style server on this machine or another computer, with an accuracy test on 139
      made-up searches (deploy/LOCAL-AI.md). Searches then never leave the school.
- [x] Counselor role (2026-12-16): an account that only reaches the Alerts page (concerning searches and flagged
      blocked sites), and can mark alerts reviewed with a note.
- [x] Safety alerts: AI chatbot prompts (2026-12-16, extension 0.23.0), **off by default**. What students type into
      AI chatbots (ChatGPT, Claude, Gemini and others) is checked like searches; only flagged messages are kept past a
      few days, and they go to Alerts only (teachers get nothing). **A school must tell students and parents before
      turning it on** (deploy/AI-PROMPTS.md).
- [x] AI chatbot and search history (2026-12-17): every AI chatbot message and recorded search is kept (forever by
      default, admin-set time), searchable on Alerts → AI chatbot history / Search history (admins only),
      with admin CSV export for one student or everyone (every row, or a summary per student for parent reports).
      Counselors get Alerts → Student lookup: one student at a time, searches and AI chats together, logged.
      **Schools need a student and parent disclosure to use it** (deploy/AI-PROMPTS.md).
- [x] Alert emails (2026-12-16): counselors and admins can get an email when a new alert shows up (right away or a
      daily summary, with quiet hours), sent through the school's own mail account.
- [x] Timed focus sessions (2026-12-10): the class timer's "When it ends" can start a mode ("Start a mode…" opens a
      list of modes), turn the mode off, or lock screens (2026-12-11), for the whole class or one group. Saved website
      lists ("scenes") are covered by modes. Live view tidied: Mode is one button with a pop-up, no timer presets.
- [x] **Groups inside a class** (teacher request, built 2026-12-11): a teacher splits a class into groups (from ticked
      students or at random). The live view shows each group in its own colored box (active students, then not-active
      ones as smaller rows); one click picks a whole group, and every button, mode and timer then acts on that group
      only. Groups are saved per class (server/src/groups.ts) and copied when a class is sent to a sub.
- [ ] Class periods / schedule.
- [ ] Optional: list every Chromebook the server knows (Settings), and import names/rooms from Google Admin.
- [x] Substitutes (2026-12-10): send a copy of a class to another teacher, who deletes it when done.
- [ ] Co-teachers sharing one class; monitoring only during school hours.
- [x] Admin watch only (2026-12-16): an admin can look at a teacher's class without changing anything; unblock
      requests go to the teacher first.
- [x] Shared Chromebook carts (2026-12-16): "Lock in Chromebooks" in the live view, shown when a class's Chromebooks
      are also in another class. The class's signed-in Chromebooks then count only for it until End class (the other
      teacher no longer sees or controls them, and gets the rest). "🔒 Locked in ×" on a tile lets one go; "Unlock"
      lets all go (server/src/claims.ts).
- [ ] Shared carts, later: number the Chromebooks and pick a seat range (for example 1-15) when starting class.
- [x] Lock screen options for students (2026-12-14, extension 0.20.0): "Request to unlock" makes the student's tile
      glow blue on the teacher's live view until they are unlocked (or the teacher clears it), and "Message my
      teacher" chats from the lock screen while student chat is on. Site unblock requests stay on the block page
      ("Request to unblock site"), where a teacher can now also "Send to admin" without answering; only admins
      open a site for the whole school.
- [x] Essay mode (2026-12-14, extension 0.21.0): a class mode can "Block copy and paste". The student sees a short
      note, and a paste try flashes their tile on the teacher's live view for about a second (nothing is logged).
- [x] Student chat routing (2026-12-15): a student's message goes to the teacher running the class; an admin looking
      in gets it only when no teacher has the class open.
- [x] Student chat off (2026-12-15, extension 0.22.0): with chat on, students send as many messages as they like.
      With chat off they can't start one; a one-on-one message from the teacher allows exactly one reply. Class and
      group messages don't open a reply. Enforced on the server, and the lock screen follows the same rule.
- [x] Live view tiles show the student first and never the Chromebook serial number (2026-12-15).
- [x] UI refresh: new dashboard (classes, live view, modes, users, settings, light/dark) and student pages
      (extension 0.11.0), per docs/UI-REDESIGN.md. Student replies to messages: front end only, back end to do.
- [x] Logo and icons (red box icon), and a school logo admins upload (2026-12-10).
- [ ] Store screenshots.
- [ ] Privacy policy page; optional Chrome Web Store listing.
- [ ] Verified student identity (Google token) and per-device tokens; CSV class-list import.

### Phase 9: School web filter (asked for 2026-12-07)
Plan agreed with the project owner. Meant to replace the school's current filter after a few weeks of running
alongside it, so filtering starts OFF and an admin switches it on.
- [x] Policies in layers: school default → org units from Google directory sync (a sub-OU inherits) → Looser groups →
      per-student exceptions; Stricter groups and stricter exceptions beat any Looser allow. End dates on memberships
      and exceptions.
- [x] Teachers stay in charge of their class: a class mode's allowed sites open even if the filter blocks them. The
      school's **Always blocked** list (starts with the bypass-tools list) is the one thing nobody can open.
- [x] Filter admin role: an account that only reaches the Filters page.
- [x] Filters page: Overview with a Google Admin hardening checklist, Always blocked, school/OU policies, groups,
      student lookup with "where each rule comes from", test a site, site lists (built-in starters + the school's own).
- [x] Records: blocked tries per student and school-wide, bypass attempts, school-wide sites visited (no names) and
      student searches (both off until switched on), change log.
- [x] Teachers see a "Stricter filter" mark on restricted students (no reasons or group names).
- [x] Extension 0.13.0: persistent rules (survive restarts and the worker stopping, work offline), SafeSearch and
      YouTube restricted mode, blocks for IP-address sites, typed-in data: pages, Translate proxy and page caches,
      closes incognito tabs it can see, switches off VPN/proxy extensions, reports proxy takeovers.
- [x] Online block lists (asked for 2026-12-07): UT1, HaGeZi and StevenBlack category lists, downloaded by the
      school's server and refreshed nightly; picked per OU, group or student like any category, or put in Always
      blocked. Chromebooks ask the server about new sites and remember the blocked answers.
- [ ] Test at school alongside the current filter, then retire the old one.
- [ ] **AI classifier for unknown sites** (future, needs stronger server hardware): look at sites that no list knows
      (page title, text, links) and sort them into categories with a small local model, so new proxy and game sites
      get caught before the lists add them. Suggestions go to the filter admin to confirm, not straight into blocks.
      Should run on the school's own server, never sending students' browsing to an outside service.
- [ ] Policy labels as an OU source (for schools without directory sync).
- [ ] A school default packed into the extension, for a Chromebook that has never reached the server.
- [ ] Keyword blocks; time windows (school hours vs after hours); off-campus rules for schools that send Chromebooks home.
- [x] Close the gap on the first visit to a site on an online list (it can show for a moment before the Chromebook
      hears back): a shared answer cache, or the most-visited sites of each list sent with the policy.
- [x] Before a big online list is switched on, check the server has the disk space (about 150 MB per million sites)
      and warn on the Online lists page if it doesn't.
- [x] Recommended starting setup on the Filters Overview (only adds blocks), and a "Last 24 hours" summary card.
- [ ] A page listing who holds the admin and filter-admin roles, since they can read the records (searches, visits).
- [ ] Safety alerts: flag everyday words in an imported list (e.g. "ice" in drug slang) for a counselor to trim
      before the list goes live.

### Later: from the project owner's to-do list (2026-12-06 and 2026-12-08)
- [ ] District calendar that knows A days and B days and the bell schedule, so classes start on their own on time.
- [ ] Publish the Claude chat histories of this build, so other AIs (and people) can learn the codebase and change it.
- [ ] Network and load test that measures bandwidth and server use, to tell new schools what computer can run it.
- [ ] Fully local mode: only the extension hosted online, everything else on the school's own server; Chromebooks
      use the local server first and fall back to the tunnel, to save bandwidth.
- [ ] Off-campus mode for schools that send Chromebooks home (see Phase 9).
- [ ] Play sound: hidden on the teacher dashboard for now (2026-12-16).
- [ ] Verified Google sign-in: back end built, hidden in the dashboard until we get Google to issue tokens
      (Dec 14 test: "Google gave no token"). Turn it back on with SHOW_VERIFIED_SIGNIN in server/public/app.js.
- [ ] Keep future features in smaller pull requests than PR 2 (filter, online lists, unblock requests, Check a site
      and safety-list imports landed together).

## Out of scope for now
Recording or storing screens, keystroke logging, anything that runs outside school-managed accounts.
