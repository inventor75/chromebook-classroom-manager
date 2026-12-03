#!/usr/bin/env bash
# Safe updater for a Classroom Manager server install.
#
#   sudo /opt/classroom/deploy/update.sh            update to the latest code on GitHub
#   sudo /opt/classroom/deploy/update.sh --check    show what would change, change nothing
#   sudo /opt/classroom/deploy/update.sh --rollback go back to the version before the last update
#   --yes                                           don't ask for confirmation (first run only)
#
# What it does: backs up the database, pulls the new code, installs dependencies if they changed,
# type-checks, restarts the service, and waits for /health. If anything fails it puts the previous
# code back and restarts again.
#
# What it never touches: server/.env, the database, service-account.json, backups/. They are not in git.
#
# The first run connects an existing, non-git install to GitHub (after showing you what differs and
# saving a copy of the current code).
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/classroom}"
SERVICE_USER="${SERVICE_USER-classroom}"       # empty = run as the current user (used by tests)
SERVICE_NAME="${SERVICE_NAME:-classroom}"
REPO_URL="${REPO_URL:-https://github.com/inventor75/chromebook-classroom-manager.git}"
BRANCH="${BRANCH:-main}"
HEALTH_URL="${HEALTH_URL:-http://localhost:3000/health}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-30}"
SKIP_SYSTEMD="${SKIP_SYSTEMD:-0}"              # tests / containers
ALLOW_NON_ROOT="${ALLOW_NON_ROOT:-0}"          # tests

CHECK=0; YES=0; ROLLBACK=0
usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --yes) YES=1 ;;
    --rollback) ROLLBACK=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
as_app() { if [ -n "$SERVICE_USER" ] && [ "$(id -u)" = 0 ]; then sudo -H -u "$SERVICE_USER" "$@"; else "$@"; fi; }
git_app() { as_app git -C "$APP_DIR" "$@"; }

# ---------- preconditions ----------
[ "$(id -u)" = 0 ] || [ "$ALLOW_NON_ROOT" = 1 ] || die "Run this with sudo."
for c in git node npm curl; do command -v "$c" >/dev/null || die "'$c' is not installed."; done
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || die "Node 22.13 or newer is required (found $(node -v))."
[ -d "$APP_DIR/server" ] || die "$APP_DIR/server not found. Is APP_DIR right?"

# ---------- helpers ----------
backup_db() {
  if [ -f "$APP_DIR/server/classroom.db" ] && [ -f "$APP_DIR/deploy/backup.mjs" ]; then
    say "Backing up the database"
    as_app node "$APP_DIR/deploy/backup.mjs" "$APP_DIR/server/classroom.db" "$APP_DIR/backups" \
      || die "Database backup failed, so nothing was changed."
  else
    echo "(no database or backup tool found yet; skipping the database backup)"
  fi
}

restart_service() {
  if [ "$SKIP_SYSTEMD" = 1 ]; then echo "(service restart skipped)"; return 0; fi
  systemctl restart "$SERVICE_NAME"
}

wait_healthy() {
  local i
  for ((i = 0; i < HEALTH_TIMEOUT; i++)); do
    if curl -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

install_deps_if_needed() {  # $1 = the commit we came from
  if ! git_app diff --quiet "$1" HEAD -- server/package.json server/package-lock.json \
     || [ ! -d "$APP_DIR/server/node_modules" ]; then
    say "Installing dependencies"
    # `npm ci` installs exactly what the lockfile says and never rewrites it. (`npm install` can edit
    # package-lock.json, which would make the next update refuse to run over "local changes".)
    if [ -f "$APP_DIR/server/package-lock.json" ]; then
      as_app bash -c "cd '$APP_DIR/server' && npm ci --no-audit --no-fund"
    else
      as_app bash -c "cd '$APP_DIR/server' && npm install --no-audit --no-fund"
    fi
  fi
}

typecheck() {
  if [ -x "$APP_DIR/server/node_modules/.bin/tsc" ]; then
    say "Type-checking"
    as_app bash -c "cd '$APP_DIR/server' && npm run -s typecheck"
  else
    echo "(type-check skipped: dependencies are not installed)"
  fi
}

# Everything that must succeed after the new code is on disk.
activate() { install_deps_if_needed "$1" && typecheck && { say "Restarting"; restart_service; } && wait_healthy; }

notes_after() {  # $1 = commit we came from
  if [ "$SKIP_SYSTEMD" != 1 ]; then
    local f
    for f in classroom.service classroom-backup.service classroom-backup.timer; do
      if [ -f "$APP_DIR/deploy/$f" ] && [ -f "/etc/systemd/system/$f" ] && ! cmp -s "$APP_DIR/deploy/$f" "/etc/systemd/system/$f"; then
        echo "NOTE: deploy/$f differs from the installed copy. To apply it:"
        echo "      sudo cp $APP_DIR/deploy/$f /etc/systemd/system/ && sudo systemctl daemon-reload"
      fi
    done
  fi
  if ! git_app diff --quiet "$1" HEAD -- extension; then
    echo "NOTE: the student extension changed. Chromebooks do NOT get it from this update."
    echo "      Bump the version in extension/manifest.json, re-pack and copy it to extension-dist/"
    echo "      (see deploy/EXTENSION.md), or publish it through the Chrome Web Store."
  fi
}

rollback_to() {  # $1 = commit to restore, $2 = commit we were trying to deploy
  say "Rolling back to $(git_app rev-parse --short "$1")"
  git_app reset -q --hard "$1"
  install_deps_if_needed "$2" || true
  restart_service || true
  if wait_healthy; then echo "The previous version is running again."; else echo "WARNING: still not healthy after the rollback. Check: journalctl -u $SERVICE_NAME -n 50" >&2; fi
}

# ---------- first run: connect an existing install to GitHub ----------
bootstrap() {
  say "First run: connecting $APP_DIR to $REPO_URL"

  if [ "$CHECK" = 1 ]; then   # look only: compare against a throwaway git directory, touch nothing in APP_DIR
    local tmp; tmp=$(as_app mktemp -d)
    as_app git init -q "$tmp"
    as_app git --git-dir="$tmp/.git" remote add origin "$REPO_URL"
    as_app git --git-dir="$tmp/.git" fetch -q origin "$BRANCH"
    as_app git --git-dir="$tmp/.git" read-tree "origin/$BRANCH"
    say "Files that differ from GitHub (M = would be overwritten, D = would be added)"
    as_app git --git-dir="$tmp/.git" --work-tree="$APP_DIR" diff --name-status
    rm -rf "$tmp"
    echo; echo "--check: nothing was changed."; exit 0
  fi

  backup_db
  as_app mkdir -p "$APP_DIR/backups"; as_app chmod 700 "$APP_DIR/backups"
  local keep=() p stamp archive
  for p in server extension deploy PLAN.md; do [ -e "$APP_DIR/$p" ] && keep+=("$p"); done
  stamp=$(date +%Y%m%d-%H%M%S)
  archive="$APP_DIR/backups/code-before-git-$stamp.tgz"
  as_app tar czf "$archive" -C "$APP_DIR" --exclude=node_modules --exclude='.env' --exclude='*.db' --exclude='*.db-*' \
    --exclude='service-account*.json' "${keep[@]}"
  echo "Saved a copy of the current code (no secrets or data) at: $archive"

  git_app init -q -b "$BRANCH"
  git_app remote add origin "$REPO_URL" 2>/dev/null || git_app remote set-url origin "$REPO_URL"
  git_app fetch -q origin "$BRANCH"
  git_app read-tree "origin/$BRANCH"   # fills the index only; leaves your files alone

  say "Files that differ from GitHub"
  echo "M = changed here, will be OVERWRITTEN with the GitHub version (your copy is in the archive above)."
  echo "D = missing here, will simply be added."
  if [ -z "$(git_app diff --name-status)" ]; then echo "(none: the server already matches GitHub)"; else git_app diff --name-status; fi

  if [ "$YES" != 1 ]; then
    [ -t 0 ] || die "Not a terminal. Re-run with --yes to continue."
    read -r -p "Continue? [y/N] " ans
    [[ "$ans" =~ ^[Yy]$ ]] || { as_app rm -rf "$APP_DIR/.git"; die "Cancelled. Nothing was changed."; }
  fi

  git_app reset -q --hard "origin/$BRANCH"
  git_app branch -q --set-upstream-to="origin/$BRANCH" "$BRANCH" 2>/dev/null || true
  if ! activate "$(git_app hash-object -t tree /dev/null)"; then
    die "The service did not come back healthy. Restore the code from $archive and restart: journalctl -u $SERVICE_NAME -n 50"
  fi
  say "Done. Now running $(git_app rev-parse --short HEAD)"
  notes_after "$(git_app hash-object -t tree /dev/null)"
}

# ---------- normal update ----------
update() {
  local dirty prev new
  dirty=$(git_app status --porcelain --untracked-files=no)
  [ -z "$dirty" ] || die $'There are local changes to tracked files:\n'"$dirty"$'\nSave or discard them first (git -C '"$APP_DIR"$' diff), then re-run.'

  prev=$(git_app rev-parse HEAD)
  git_app fetch -q origin "$BRANCH"
  new=$(git_app rev-parse "origin/$BRANCH")
  if [ "$prev" = "$new" ]; then echo "Already up to date ($(git_app rev-parse --short HEAD))."; exit 0; fi

  say "Incoming changes ($(git_app rev-parse --short "$prev") -> $(git_app rev-parse --short "$new"))"
  git_app log --oneline --no-decorate "$prev..$new" || true
  git_app diff --stat "$prev" "$new" | tail -n 25
  [ "$CHECK" = 1 ] && { echo; echo "--check: nothing was changed."; exit 0; }

  git_app merge-base --is-ancestor "$prev" "$new" \
    || die "GitHub history was rewritten, so a normal update can't apply. If you are sure: git -C $APP_DIR reset --hard origin/$BRANCH, then re-run."

  backup_db
  printf '%s\n' "$prev" | as_app tee "$APP_DIR/.deploy-prev" >/dev/null
  git_app merge -q --ff-only "origin/$BRANCH"

  if ! activate "$prev"; then
    rollback_to "$prev" "$new"
    die "The update failed and was rolled back."
  fi
  say "Done. Now running $(git_app rev-parse --short HEAD)"
  notes_after "$prev"
}

do_rollback() {
  [ -f "$APP_DIR/.deploy-prev" ] || die "No previous version recorded (.deploy-prev is missing)."
  local target current
  target=$(tr -d '[:space:]' < "$APP_DIR/.deploy-prev")
  current=$(git_app rev-parse HEAD)
  git_app cat-file -e "$target^{commit}" 2>/dev/null || die "Recorded version $target is not in the repository."
  [ -z "$(git_app status --porcelain --untracked-files=no)" ] || die "There are local changes to tracked files; save or discard them first."
  [ "$CHECK" = 1 ] && { echo "Would roll back $(git_app rev-parse --short "$current") -> $(git_app rev-parse --short "$target")"; exit 0; }
  backup_db
  git_app reset -q --hard "$target"
  activate "$current" || die "Rolled the code back, but the service is not healthy: journalctl -u $SERVICE_NAME -n 50"
  say "Rolled back to $(git_app rev-parse --short HEAD)"
  echo "Note: the next normal update will move forward to the latest GitHub version again."
}

# ---------- main ----------
if [ ! -d "$APP_DIR/.git" ]; then
  [ "$ROLLBACK" = 0 ] || die "Nothing to roll back: this install is not connected to git yet."
  bootstrap
elif [ "$ROLLBACK" = 1 ]; then
  do_rollback
else
  update
fi
