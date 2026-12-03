# UI redesign: agreed design (screens 1 to 7)

Status: **designed, not built yet.** The screens were agreed one at a time with inline mockups. Screen 7 (Settings) was
shown but is not signed off; screen 8 (student-facing pages) is still to design. Nothing here has changed the app.

## Look
| Role | Light | Dark |
|---|---|---|
| Header / nav | deep purple `#2A0F55` | `#220F45` on midnight page `#17092F` |
| Selected, links, secondary buttons | purple `#5B2BB5` | `#8B63DA` |
| Main action, alerts | bright red `#E8183C` | `#FF2D55` |
| Page | lilac `#F4EFFB` | midnight `#17092F` |

- Light is the default (teachers prefer it). Dark is available through a three-way toggle (auto / sun / moon) in the
  header, remembered per browser. Settings has a "Default look" for the whole school.
- The logo is still black and white. A red square is the placeholder; the owner will colour the logo from this palette.
- Student-facing pages (lock screen, teacher message pop-up, site-blocked page, toolbar pop-up) use the same look.
- Red is rare on purpose: only the main action (Lock class, Save, Sign in) and alerts (blocked-site tries).

## Screens
1. **Sign-in.** Card with logo, the school name (existing `SCHOOL_NAME` setting) above the app name, "Sign in with
   Google" first, then username and password, then an optional admin-written **sign-in notice** (new setting, about 300
   characters, plain text, no agreement checkbox).
2. **Class list.** Equal-size cards in a grid; an admin sees one group per teacher. Each card: name, period, "x of y
   online", student initials with "+N more", a small red **Watch class** button (the card itself is not clickable) and an
   **Edit** arrow that opens the editor under the card's row, in place (not a separate page). The "no Chromebooks yet"
   banner has an X and stays dismissed (remembered per teacher).
3. **Live class view.** Controls in three labelled groups: *Screens* (Lock, Unlock), *Tell students* (Message, Open a
   page; each opens a small box), *Tabs and sound* (Close tabs, Mute). Further features are added to these groups later.
   Mode row: pick a mode, Start / Stop, an "Active" tag. **End class** is a quiet outlined button at the top right.
   Tiles are in two sections: **Active now** (full tiles, alphabetical) and **Not active** (thin bars, one line each).
   A student moves to Not active after about 2 minutes with no frames and moves back as soon as frames arrive. Bars show
   the reason (away, screen locked, offline), the last-seen time and the last page; they stay selectable and clickable.
4. **Zoomed student.** Large live screen on the left. Right: open tabs (X per tab, Close all), "Just this student"
   actions, and recent blocked-site tries. The Chromebook room/number is shown only when Google Admin provides it.
5. **Modes page.** "Shared by your admin" and "Yours" card sections; "Make my own copy"; the editor opens in place with
   Only allow / Block / No limits, switches for One tab only and Mute audio, and removable site chips.
   **Change wanted:** an admin can share *and unshare* a mode later (today sharing is fixed when it is made).
6. **Users page.** "+ Add account" opens in place with two tabs (Username and password / Google sign-in only). The
   field is labelled **Name**. Filters: Everyone, Admins, Teachers only. A "..." strip per row: Set password, Link Google
   email, Make admin or teacher, Remove account (the last admin can't be removed or demoted).
7. **Settings** (proposed, not signed off). A left menu with one section on the right: School, Server, Chromebooks,
   Sign-in, Google directory, Identity check, Backups, Activity log. A dot beside each shows set up or not set up.
   Optional features that aren't set up show a dashed card with a **Set up** button, so they can be skipped in the setup
   wizard and enabled later.

## Later to-dos noted during the design
- **Teacher import from Google OUs should be reviewed.** After an import, an admin sees each person and approves or
  rejects them before they become users. Student OUs stay automatic. Today the directory sync adds teachers on its own.
- Admin share/unshare of modes (screen 5).
- Off-server backups and a backup of the extension signing key before real classes start.
