# Chromebook Classroom Manager — Plan

Open-source, self-hosted classroom management for Google-managed Chromebooks.

## Architecture
- `server/`    Node + TypeScript (Fastify, ws, SQLite). Runs on the school Ubuntu server.
- `server/public/` Teacher dashboard (starts as plain HTML/JS, no build step).
- `extension/` Chrome MV3 extension, force-installed on student Chromebooks via Google Admin.

## Assumptions (change if wrong)
- Sized for a few hundred Chromebooks, with up to ~75 watched at once.
- Ubuntu server on the school network; Chromebooks used on campus only.
- Stack: TypeScript.

## Phases
1. Foundations + skeleton (student connects, teacher sees online)  DONE
2. Teacher login (Google, domain-restricted) + SQLite + teacher/admin-made classes  DONE (needs Google client ID to go live)
3. Roster import (CSV, then Google Directory/Classroom sync) -- deferred by owner; classes use pasted emails for now
4. Screen viewing (thumbnails, then live view)
5. Control: push URL, lock screens, allow/block rules, class sessions
6. Deploy: HTTPS (Caddy), Google Admin force-install/policies, pilot class
7. Hardening: audit log, student-visible indicator, retention limits, tamper resistance

## Privacy rules (built in from the start)
- Monitoring only during an active class session.
- Only school-managed devices/accounts.
- Visible "monitoring active" indicator on student screen.
- No screenshots stored by default.
- Get district sign-off (FERPA / CIPA / COPPA).
