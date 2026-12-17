# School web filter

Classroom Manager can filter the web for every student, all day, whether or not a class is running. It is managed on
the **Filters** page (admins, and *filter admin* accounts that see only that page). It starts **off**: switch it on
at the top right of the Filters page when you are ready. It can run alongside another filter while you test it.

## How a student's rules are worked out

1. **School default**: applies to everyone.
2. **Org units** from Google directory sync (Settings → Google directory). A sub-OU inherits from its parent and only
   lists what it changes, so `/Students/High School` can lift the "Social media" list that `/Students` blocks.
3. **Looser groups**: open extra sites for some students (a class that needs CAD sites).
4. **A student's own exception** (Looser or Stricter), with a required reason and an optional end date.
5. **Stricter groups** and stricter exceptions: their blocks beat every Looser allow, and they can only tighten
   settings. A Stricter group can also limit students to a short list of sites.

On top of that:

- **Teachers are in charge of their class.** While a class mode with allowed sites is running, those sites open for
  the class even if the filter blocks them (health sites a filter catches by mistake, for example). When the mode
  ends, the filter is back in full. A teacher's block list adds to the filter.
- **Always blocked**: a school-wide list nothing can open, not even a teacher. It starts with the built-in bypass-tools
  list (web proxies, VPN sites, Google Translate's website view, page caches and archives). Keep it short.

The Students part of the Filters page shows any student's rules and where each one comes from, and **Test a site**
says whether an address opens for them and which rule decided.

Teachers see a **Stricter filter** mark on students under a Stricter group or exception, with no group name or reason.

## What the extension does (0.13.0 and later; online lists need 0.14.0, unblock requests 0.15.0)

- Installs the rules as Chrome's own network rules that **persist**: they survive browser restarts, extension updates
  and the background worker being stopped, and keep working when the server can't be reached.
- Blocked sites inside allowed pages (iframes) are blocked too.
- SafeSearch on Google, Bing, DuckDuckGo and Yahoo; YouTube restricted mode (Moderate or Strict).
- Blocks sites opened by IP address and pages typed in as `data:` addresses.
- Closes incognito tabs it can see, switches off VPN and proxy extensions the school didn't install (or every such
  extension, or only reports them), and reports another extension taking over the proxy setting.
- Reports blocked tries and bypass attempts for the Records pages.

Older extensions ignore the filter; the Overview lists Chromebooks not running the current rules.

## Getting started

The Overview has a **Recommended starting setup** button. It shows what it would change first, then: switches on
the UT1 and HaGeZi adult, gambling, malware and bypass lists; makes the school default block adult, gambling and
malware sites with SafeSearch, YouTube Moderate, IP-address and data: blocks, closing incognito tabs and switching off
VPN extensions; and puts the bypass lists in Always blocked. It only adds: nothing is removed or loosened, games and
social media are left to you, and filtering stays off until you switch it on.

The Overview's **Last 24 hours** card shows blocked tries (and the 24 hours before), the most blocked sites, bypass
attempts and waiting unblock requests, which helps when comparing with another filter during a test.

## Google Admin settings you still need

An extension can't close every gap on its own. The Overview of the Filters page has the checklist: turn off incognito
and guest mode, limit sign-in to your domain, turn off developer tools, block `chrome://extensions` and similar pages,
block other extensions, turn off DNS-over-HTTPS (if you also run a DNS filter), and keep ChromeOS updated.

## Records

- **Blocked tries**: per student and a school-wide "most blocked" list, with a one-click "Allow for everyone". 90 days.
- **Bypass attempts**: incognito, VPN/proxy extensions, proxy changes, `data:` pages. 90 days.
- **Sites visited** (off until switched on): a daily count per site for the whole school, no student names.
- **Searches** (off until switched on): what students searched for on the main search engines and YouTube. Kept
  forever by default ("Keep searches" sets a shorter time). Admins can also search and export them (CSV) on
  Alerts → Search history. Tell students and parents that searches are recorded and
  kept, and check your school's privacy policy, before switching it on.
- **Change log**: every change on the Filters page, one year.

## AI check of searches (safety alerts)

Settings → Safety alerts → **AI check of searches** adds a second check on top of the word lists. It needs **Record
student searches** on. Every 15 minutes (adjustable) during the school hours set there, the server sends the searches
recorded since the last check to an AI checker and turns any that score at or above the cutoff into a safety alert
(marked "AI check" in the log). Nothing is blocked, and teachers see nothing from it.

- **What is sent:** only the search words. No name, email, class, Chromebook or time. Email addresses, web
  addresses, @handles and runs of 5 or more digits inside a search are replaced first, and each different search is
  sent once. The server matches the answers back to students itself.
- **What was sent** lists every batch word for word (kept 30 days), so an admin can check it.
- **Checker:** OpenAI's moderation endpoint (free; OpenAI's data controls page lists it as not used for training and
  not retained). It needs an OpenAI API key, which is stored on the server and never shown again; the
  `OPENAI_API_KEY` environment variable wins if set. Other checkers can be added in `server/src/ai-check.ts`.
- **Before switching it on:** sending students' searches to an outside service usually needs your district's data
  privacy agreement with that company. Use **Try it** to see the scores for a few searches and set the cutoff.
- Set the school's **time zone** there too: a Docker server runs in UTC unless TZ is set.
- The same check can also look at what students send to AI chatbots, if the school turns that on (off by default; it
  needs a student/parent disclosure first). See [AI-PROMPTS.md](AI-PROMPTS.md).

## Site lists

Built-in lists are short starters of well-known sites (bypass tools, games, social media, video, music, shopping, AI
chatbots). Add your own by pasting sites, for example from a blocklist you trust; a list can hold 20,000 sites.

## Online block lists

For the rest of the internet, switch on maintained category lists under **Filters → Online lists**. The server
downloads each list straight from its makers when you switch it on, then refreshes it every night at about 2 AM
(server time). A list that is on shows up as a category everywhere you pick categories, at the strength of that place:

- picked in the school default, an org unit, a Looser group or a looser exception: an ordinary block, lifted by
  allowed sites;
- picked in a Stricter group or stricter exception: a stricter block that no allowed site lifts;
- picked in **Always blocked**: nothing opens it, not even a teacher's class mode.

A teacher's allowed sites still open anything on a list, unless the list is in Always blocked, as with every other block.

| Source | Lists | License |
|---|---|---|
| [UT1 blacklists](https://dsi.ut-capitole.fr/blacklists/), Université Toulouse Capitole | adult, mixed adult, dating, gambling, games, social networks, chat, audio/video, drugs, hate/violence, hacking, piracy, proxies/redirectors, VPN, exam cheating, malware, phishing (UT1 now ships phishing inside malware, so the two hold the same sites), cryptomining | CC BY-SA 4.0 |
| [HaGeZi DNS blocklists](https://github.com/hagezi/dns-blocklists) | NSFW, gambling, threat intelligence, DoH/VPN/proxy bypass | GPL-3.0 |
| [StevenBlack hosts](https://github.com/StevenBlack/hosts) | porn, gambling, social (category extensions) | MIT (built from sources with their own licenses) |

The lists are not copied into this repository or sent anywhere: each school's server downloads them for its own use
and only answers "is this site blocked?" for its Chromebooks. The Filters page shows the credits and licenses.

**How Chromebooks use them.** The lists are far too big for Chrome's rule limits (UT1's adult list alone has about 4.6
million sites), so they stay on the server. The first time a student opens a site, the extension asks the server and
remembers a "blocked" answer as a Chrome rule of the right strength, which keeps working offline. The very first visit
to a listed site can show for a moment before the tab moves to the block page. To close that gap for everyone else,
the server remembers each site a Chromebook found on a list (the site only, never the student) and sends the 1,000
most-hit ones to every Chromebook ahead of time, within about a minute. So one student's first visit protects the
whole school, and the common sites are blocked straight away. Learned answers start over when the
student's policy changes or a list is refreshed.

**Server size.** Storage is about 150 MB per million sites (UT1 adult: about 4.6 million sites, about 700 MB of disk and about 1.2 GB of memory while it
downloads). A refresh of a million-site list
takes a few seconds and runs in small steps, so the server keeps answering Chromebooks meanwhile. If a download fails,
the old copy stays in use and the error shows next to the list; it is tried again an hour later.

**Room check.** A list that would fill the server could stop the whole app, not just the filter. So the server checks
before a list is switched on, before each download, and again once the real size is known: it must leave at least
1 GB of disk free (about 150 MB per million sites, and a refresh briefly keeps the old copy too), and have the memory
to read the download (about 300 MB per million sites). The Online lists page shows the free disk and memory, what each
list needs, and why a list can't be switched on. A refresh that doesn't fit keeps the old copy and shows the reason.
HaGeZi lists are downloaded through the jsDelivr CDN, with GitHub as the backup address.

Use **Is a site on a list?** on the same page to see which lists hold a site, and **Test a site** on the Students page
to see what a particular student gets.

## Unblock requests

The block page has an **Ask to unblock** button, with a box for the reason. Sites on the Always blocked list don't get
the button, and the server refuses them too.

- **In class** (a class the student is in is in session, or has a mode running), the request pops up in the teacher's
  dashboard. The teacher can say **yes for this student**, **yes for the whole class**, or **no**. A yes opens the site
  until the class ends, even when the school filter blocks it. After a yes for a site the school filter blocks, the
  teacher is asked whether to pass it on to the admins so it can be unblocked for the whole school.
  The pop-up goes to the class's own teacher only. Admins look at teachers' classes in **watch only** (the default):
  they can see screens but change nothing and get no requests or messages. An admin who clicks **Take control** gets
  a class's requests only while that class is open in their live view and its teacher isn't signed in.
- **Out of class**, the request goes straight to **Filters → Unblock requests**. A request that the teacher hasn't
  answered by the end of class goes there too, if the school filter blocks the site.
- In the queue, an admin or filter admin handles one request at a time. **Allow for the whole school** adds the site
  to the school default's allowed sites. **Allow for this student only** opens it for that student for a
  set time, 1 hour unless the admin picks another (30 minutes to 1 week), and then it closes again by itself. Nothing is
  added to the student's own exception. Under **Decided**, **End now** closes it early. Approvals made before this
  change were saved in the student's exception and stay there until removed on the Students page.
  **Deny** closes the request. The site box can be edited first (for example, to allow only part of a site), and a
  note goes to the student. If an org unit or stricter rule still blocks the site for that student, the page says so.
- The student sees the answer on the block page, or in a message window if the page has been closed. Students can
  have one open request per site, and at most five requests in ten minutes. Requests are kept for a year.

## Check a site (teachers)

Teachers have a **Check a site** box on their classes page, and a **Check a site** button in the live class view.
They type an address and see whether the school filter blocks it: under the school default, in which org units,
which groups block or open it, and, when they pick one of their classes, which of their students it is blocked for.
Stricter groups appear as "A stricter group", without their name, and a student's stricter rule shows only as "a
stricter rule for this student". The reasons are never shown. The answer comes from the same logic the Chromebooks
use, online lists included.
