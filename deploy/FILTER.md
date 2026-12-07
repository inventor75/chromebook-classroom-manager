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

## What the extension does (0.13.0 and later)

- Installs the rules as Chrome's own network rules that **persist**: they survive browser restarts, extension updates
  and the background worker being stopped, and keep working when the server can't be reached.
- Blocked sites inside allowed pages (iframes) are blocked too.
- SafeSearch on Google, Bing, DuckDuckGo and Yahoo; YouTube restricted mode (Moderate or Strict).
- Blocks sites opened by IP address and pages typed in as `data:` addresses.
- Closes incognito tabs it can see, switches off VPN and proxy extensions the school didn't install (or every such
  extension, or only reports them), and reports another extension taking over the proxy setting.
- Reports blocked tries and bypass attempts for the Records pages.

Older extensions ignore the filter; the Overview lists Chromebooks not running the current rules.

## Google Admin settings you still need

An extension can't close every gap on its own. The Overview of the Filters page has the checklist: turn off incognito
and guest mode, limit sign-in to your domain, turn off developer tools, block `chrome://extensions` and similar pages,
block other extensions, turn off DNS-over-HTTPS (if you also run a DNS filter), and keep ChromeOS updated.

## Records

- **Blocked tries**: per student and a school-wide "most blocked" list, with a one-click "Allow for everyone". 90 days.
- **Bypass attempts**: incognito, VPN/proxy extensions, proxy changes, `data:` pages. 90 days.
- **Sites visited** (off until switched on): a daily count per site for the whole school, no student names.
- **Searches** (off until switched on): what students searched for on the main search engines and YouTube. 30 days.
  Check your school's privacy policy first.
- **Change log**: every change on the Filters page, one year.

## Site lists

Built-in lists are short starters of well-known sites (bypass tools, games, social media, video, music, shopping, AI
chatbots). Add your own by pasting sites, for example from a blocklist you trust; a list can hold 20,000 sites.
