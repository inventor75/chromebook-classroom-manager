# Google Admin guide: put the extension on student Chromebooks

This guide is for the person who manages your school's Chromebooks in the Google Admin console. It force-installs the
Classroom Manager extension on a small test group first, checks it works, and then rolls it out to everyone.

You don't need to know the code. You do need:
- a Classroom Manager server that is already running with an https address ([INSTALL.md](INSTALL.md)),
- a Google Admin account that can change **Devices → Chrome** settings,
- one Chromebook you can sign in to as a test student (a test student account is ideal),
- about 30 minutes, plus waiting time while Chromebooks pick up the change.

> **About the notes marked "Check":** this is a first version. Google changes the Admin console's menus from time to
> time, and some steps have not yet been tested on a fresh Google Workspace. They are marked **Check**. If a screen
> doesn't match, please open an issue so we can fix the guide.

---

## How it works, in one paragraph

Google Admin tells every Chromebook in an organizational unit (OU) to install the extension and not let students
remove it. You give Google Admin three things, all of which Classroom Manager shows you: the extension's **ID**, the
**update address** Chromebooks download it from, and a short **policy** that tells the extension which server to
connect to and the **student key** that proves the Chromebook belongs to your school. The extension then connects to
your server whenever a student is signed in, and the student shows up for teachers to add to classes.

Student activity only goes to **your** server. The update address is only used to download the extension itself.

## Step 0: Plan your organizational units

Changes in Google Admin apply to an OU and everything under it. So:

1. **Pick or make a test OU** with one or two test student accounts in it, for example
   `Students/Classroom Manager pilot`. To make one: **Directory → Organizational units → +** (create). Move your test
   student account into it (**Directory → Users →** the user → **Change organizational unit**).
2. **Write down which OUs your students are in.** You'll roll out to these in step 7. Don't apply the extension to
   staff or teacher OUs: it's only meant for student devices.

> The extension is set on **user** OUs (the OU of the student account that signs in), not on device OUs. That's why
> the test OU is for a test student account. Students are identified by their account, never by the device, because
> they switch Chromebooks.

## Step 1: Copy the three values from Classroom Manager

1. Sign in to Classroom Manager as an administrator.
2. Open **Settings → Chromebooks**.
3. Leave this tab open. You'll copy three things from it, each with its **Copy** button:
   - **Extension ID**: 32 lowercase letters.
   - **Update address**: an https address ending in `update.xml`.
   - **Policy**: a few lines of text that look like this (with your own address and key):
     ```json
     {
       "serverUrl": { "Value": "wss://classroom.yourschool.org" },
       "studentKey": { "Value": "a-long-random-key" }
     }
     ```

If the page says *"Enter your server's https address under Server and save it"*, do that first (**Settings → Server
→ Public address**). If it says *"This server doesn't know where the extension is published yet"*, see "Where the
extension comes from" at the end of [INSTALL.md](INSTALL.md#then-for-every-option).

**The policy contains your student key. Treat it like a password.** Don't email it or paste it into a ticket.

## Step 2: Add the extension in Google Admin

1. Open the Google Admin console (`admin.google.com`).
2. Go to **Devices → Chrome → Apps & extensions**, then click **Users & browsers** at the top.
3. On the left, select your **test OU** from step 0.
4. At the bottom right, hover over the yellow **+** button and choose **Add Chrome app or extension by ID**.
   **Check:** in some versions of the console, the icon is a puzzle piece or the menu is labelled differently.
5. In the box that opens, choose **From a custom URL**.
6. Paste the **Extension ID** and the **Update address** from step 1. Click **Save**.

The extension now appears in the list for that OU.

## Step 3: Force-install it and pin it

Click the extension in the list. A panel opens on the right.

1. Under **Installation policy**, choose **Force install**. If your console offers **Force install + pin to browser
   toolbar** (or **+ pin to ChromeOS taskbar**), choose the toolbar one. **Check:** Google has used both names; the
   one you want puts the extension's icon next to the address bar.
2. If there's a separate **Pin to browser toolbar** setting, turn it on.

Why pin it: students join a class by clicking the extension's icon and typing the code the teacher shows. If it isn't
pinned, they have to find it under the puzzle-piece menu.

Don't click Save yet.

## Step 4: Paste the policy

Still in the extension's panel:

1. Find **Policy for extensions**. **Check:** it may be further down the panel, under a heading such as "Managed
   configuration".
2. Paste the **Policy** from step 1, exactly as copied, including the outer `{` and `}`.
3. Optional extras. Add them inside the outer braces, each separated by a comma:
   - `"group": {"Value": "Grade 7"}` gives everyone in this OU a label. Teachers can then add the whole group to a
     class at once. Use a different label for each grade or school OU (see step 7).
   - `"askForEmail": {"Value": true}` is only for Chromebooks where students are **not** signed in to Google
     accounts. The extension asks the student to type their school email once.

   With both, the policy looks like this:
   ```json
   {
     "serverUrl": { "Value": "wss://classroom.yourschool.org" },
     "studentKey": { "Value": "a-long-random-key" },
     "group": { "Value": "Grade 7" }
   }
   ```
4. Click **Save** (top right).

If Google Admin says the JSON is invalid, a quote or comma is usually missing. Paste the policy again from Classroom
Manager and add the extras carefully. Every name and text value needs straight double quotes (`"`), not curly ones
(`" "`) from a word processor.

## Step 5: Hide the policy page from students

Students can normally open `chrome://policy` on their Chromebook and see the policy, including your student key. Block
that page for student OUs:

1. Go to **Devices → Chrome → Settings → Users & browsers**, and select the test OU.
2. Find **URL blocking** (search the page for "URL blocking"), and add these to **Blocked URLs**:
   ```
   chrome://policy
   chrome://extensions
   ```
   **Check:** whether blocking `chrome://extensions` gets in the way of anything else your school does. It isn't
   required; `chrome://policy` is the important one.
3. Click **Save**.

You'll check this worked in step 6. If the key ever leaks, make a new one in Classroom Manager (**Settings → Server →
Make a new key**) and paste the new policy into every OU that has it.

> You'll need `chrome://policy` yourself for testing in step 6. Use a **test account in an OU without this block**, or
> do step 5 after step 6.
> **Check:** the order of steps 5 and 6. We suggest testing first, then blocking.

## Step 6: Test on one Chromebook

1. Sign in to a Chromebook as the test student (or sign out and back in if already signed in).
2. Open `chrome://policy` and click **Reload policies**. You should see:
   - `ExtensionInstallForcelist` (or `ExtensionSettings`) listing the extension ID. **Check:** which one recent
     versions show.
   - Under the extension's own section, `serverUrl` and `studentKey` (the key's value may be hidden).
3. Open `chrome://extensions`. The **Classroom Manager (Student)** extension should be listed, with a building icon meaning
   "installed by your administrator". It can take a few minutes to appear. Restarting the Chromebook speeds it up.
4. Check the extension's icon is pinned next to the address bar.
5. In Classroom Manager, open **Settings → Chromebooks → Connected Chromebooks** and click **Refresh**. The test
   student should be listed as connected.
6. Ask a teacher (or use a teacher account yourself) to make a class, add the test student, and try viewing the
   screen and pushing a web page. While a teacher is watching, the Chromebook shows a notice that it's being watched.
7. If you did step 5: open `chrome://policy` again. It should now be blocked.

If it doesn't work, see [Troubleshooting](#troubleshooting) below before rolling out further.

## Step 7: Roll out to everyone

Once the test works, add the extension to your student OUs. Two ways:

- **Simplest:** select the **parent OU** that contains all your students (for example `Students`) and repeat steps
  2 to 5 there. Every OU under it gets the extension.
- **With a group label per grade:** after doing the parent OU, select each grade's OU, click the extension, click
  **Override**, change only the `"group"` value in the policy, and save. **Check:** that an overridden child OU keeps
  the force-install setting from the parent and only changes the policy.

Tips:
- Roll out to one grade or one school first, during a quiet week, and tell those teachers it's coming.
- Remove the extension from the test OU only if the test OU is **outside** the student OUs; otherwise it already
  inherits it.
- New students get the extension automatically the first time they sign in, as long as their account is in a student
  OU.

### Chromebook codes need enrolled Chromebooks

Teachers can use a *Chromebook code* to tie a Chromebook (for example one in a classroom cart) to their class. That
only works on Chromebooks **enrolled** in your Google Admin domain, with a student from your domain signed in, and the
extension force-installed as above. Chrome refuses to tell the extension the device ID anywhere else (personal or guest
Chromebooks). *Student codes* work everywhere. If you set **Asset ID** or **Location** for devices in Google Admin,
Classroom Manager uses it as the Chromebook's name until a teacher renames it.

## Optional: control when the extension updates

By default, new versions of the extension arrive by themselves within a few hours. If your school reviews software
before it reaches students, Google Admin can **pin** the extension to a version: see Google's help article
"Pin Chrome app or extension updates". When you've reviewed a new release, move the pin. The server keeps working with
the previous extension version, so a pinned version won't break when you upgrade the server.

You are trusting whoever controls the update address with code that runs on student Chromebooks. The source code is
public so anyone can check what a release does. If you'd rather not depend on anyone else, you can build and host your
own copy: [deploy/EXTENSION.md, option B](../deploy/EXTENSION.md#b-host-your-own-copy).

## Optional: more checks on who a student is

These are in Classroom Manager's **Settings → Security**, and each has its own guide:
- **Verified Google sign-in** ([deploy/VERIFIED-SIGNIN.md](../deploy/VERIFIED-SIGNIN.md)) adds one more Google Admin
  step: marking a Google Cloud client as **Trusted** for your student OUs.
- **Device keys** need nothing in Google Admin.

## Turning it off

To remove the extension from an OU: **Devices → Chrome → Apps & extensions → Users & browsers**, select the OU, click
the extension and choose **Remove** (or set the installation policy to **Block** to keep it off). Chromebooks remove it
the next time they pick up policy. Screen locks and website rules are released when the extension can't reach the
server, so a student is never left locked out.

---

## Troubleshooting

Start with the test Chromebook. Open `chrome://policy`, click **Reload policies**, then open `chrome://extensions`.

| What you see | What it usually means | What to do |
|---|---|---|
| The extension ID isn't in `chrome://policy` at all | The student account isn't in the OU you changed, or the change hasn't arrived yet | Check the user's OU under **Directory → Users**. Wait 10 minutes, click **Reload policies**, or restart the Chromebook. |
| It's in `chrome://policy` but `chrome://extensions` says it **could not be downloaded** | The Chromebook can't reach the update address | Open the update address in a browser on that Chromebook. If your web filter blocks it, allow that address. |
| `chrome://extensions` says **package is invalid** or **CRX_REQUIRED_PROOF_MISSING** | The ID and update address don't match | Copy both again from **Settings → Chromebooks**, exactly. |
| The extension is installed but the student never shows as connected | Wrong server address or key in the policy, or the server can't be reached | Check the policy's `serverUrl` starts with `wss://` and matches your https address, and that `studentKey` matches **Settings → Server**. Open `https://<your address>/health` on the Chromebook. Check your web filter allows your server's address, including WebSockets. |
| Students connect, then drop every few minutes | Something between the Chromebook and server cuts long connections (a web filter, proxy or firewall) | Allow your server's address in the filter without SSL inspection. **Check:** which filters need this. |
| Students show up without a group | The `"group"` value is missing in that OU's policy | Check the policy for the OU the **student** is in. |
| A student's email is blank, or they're asked to type it | The Chromebook isn't signed in to a Google account from your domain | Expected on unmanaged or guest sessions. Use `askForEmail` only if your students don't use Google accounts. |
| Google Admin rejects the policy | The JSON has a typo | Paste it again from Classroom Manager. Use straight quotes and check the commas. |

Still stuck? On the test Chromebook, take a screenshot of `chrome://policy` (**hide the student key first**) and of
`chrome://extensions`, and open an issue on the project's GitHub page.
