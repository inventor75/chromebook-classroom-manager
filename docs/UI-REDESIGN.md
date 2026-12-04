# UI redesign: agreed design (screens 1 to 8)

Status: **designed, not built yet.** The screens were agreed one at a time with inline mockups. Screens 1 to 8 are
signed off. Nothing here has changed the app.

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
7. **Settings.** A left menu with one section on the right. A dot beside each shows set up or not set up. Optional
   features that aren't set up show a dashed card with a **Set up** button, so they can be skipped in the setup wizard
   and enabled later. Each section has its own red **Save** at the bottom ("Saved" after; leaving with unsaved changes
   asks first). Sections:
   - **School:** school name, sign-in notice, default look.
   - **Server:** public address, student key (show / make a new one).
   - **Chromebooks:** install steps for Google Admin (ID, update address, policy, each with Copy), connected
     Chromebooks and their health, optional "names and rooms from Google Admin" card.
   - **Sign-in:** Google sign-in (client ID, domain).
   - **Google directory:** connect, OU picker, sync.
   - **Security:** verified Google sign-in (Off / Warn / Required) and device keys (own key per Chromebook,
     registration open or closed, registered list).
   - **Safety alerts:** concerning-content switch, page titles option, word lists, days kept, and its admin-only log.
   - **Backups.**
   - Under a **Records** heading at the bottom: **Activity log** (stays in Settings, admin only).
8. **Student-facing pages** (in the extension), same palette. Red only for the lock icon, the blocked icon and the one
   main button on a page.
   - **Lock screen:** always dark (midnight `#17092F`), whatever the look setting. Lock icon, the teacher's message as
     the big text ("Your screen is locked" under it, or as the main line when there is no message), then the teacher
     and class in small text ("Ms. Rivera · Algebra, Period 2").
   - **Teacher message pop-up:** white card with a purple title bar "Message from <teacher>", the message, class and
     time, and **OK**. Students can **reply**: quick buttons ("Got it", "I need help") and an optional short typed
     reply. *Front end only for now:* the reply controls are built with the redesign, the server side (teacher sees
     replies on the tile, logging) comes later.
   - **Blocked site:** "<site> isn't allowed right now", the name of the mode the class is in, "your teacher can see
     which sites were tried", and **Go back**. No "ask to allow" button.
   - **Toolbar pop-up:** connected-as line, Join a class (code box, red Join), then everything that is on right now:
     screen being viewed, current mode, whether pages are recorded this class, and the classes the student is in.
   - **Which-student page** (only when Chrome has no signed-in account): same card style, email box, red Save.

## Later to-dos noted during the design
- **Setup help pages linked from Settings.** Each Settings section (Google sign-in, directory sync, Chromebooks /
  extension) gets a "How do I set this up?" link to a static help page with step-by-step directions and screenshots
  of where each setting is in Google Admin and Google Cloud. Tracked in ROADMAP.md, Phase 6.
- **Student replies to teacher messages: back end.** The reply buttons and box are designed (screen 8) and built with
  the redesign; the server, the teacher's view of replies and the activity log still need doing.
- **Teacher import from Google OUs should be reviewed.** After an import, an admin sees each person and approves or
  rejects them before they become users. Student OUs stay automatic. Today the directory sync adds teachers on its own.
- Admin share/unshare of modes (screen 5).
- Off-server backups and a backup of the extension signing key before real classes start.
