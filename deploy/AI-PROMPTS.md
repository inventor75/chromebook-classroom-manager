# AI chatbot prompts (safety alerts)

Settings → Safety alerts → **AI chatbot prompts** lets the safety alerts look at what students send to AI chatbots
(ChatGPT, Claude, Gemini, Copilot, Perplexity, Character.AI and the other sites listed there) on school Chromebooks.

**It is off by default. Before you turn it on, your school must tell students and parents** (guardians) that messages
students send to AI chatbots on school devices are **recorded, kept, checked for safety, and may be shared with
parents** (for example in reports on how students use AI): for example in the acceptable use
policy or the student/parent technology agreement they sign. Check your district's and state's rules too (in the US,
for example FERPA, COPPA, CIPA and any state student-privacy law), and your data agreements if you use an online AI
checker. The Settings page shows this note next to the switch and asks again when you turn it on.

## What it does

- The extension (0.23.0 or later) runs a small script only on the AI chat sites listed in Settings. When the student
  **sends** a message (presses Enter or the send button), it reads that one message from the message box and sends it
  to your server. It does **not** log keystrokes, does not see text the student deleted or never sent, and does not
  read the chatbot's answers or anything else on the page. Other apps and other websites are not covered.
- The server checks each message against the safety-alert word lists straight away, and then with the **AI check of
  searches** (if a checker is set there: the school's own local AI, or OpenAI moderation), with the same cutoff and
  categories. Only the message text is sent to the checker, after email addresses, web addresses, @handles and long
  numbers are taken out; never the student's name, email, class, Chromebook or time.
- A flagged message becomes a safety alert on the **Alerts** page, with the site and the whole message. Only admins and
  counselors can open that page. Teachers see nothing from this, not even the red mark a concerning search gives.
- The student's extension pop-up says "Messages you send to AI chatbots are checked for safety" while it is on.

## What is kept: the AI chatbot history

- **Every message is kept** on your server, **forever by default**. An admin can choose a shorter time in Settings
  (Keep the history: 10 years down to 30 days). Messages that are part of a safety alert stay as long as the alert.
  Turning the feature off stops recording; what was already kept stays.
- **Alerts → AI chatbot history** lists every kept message, newest first: when, student, class, AI site and the
  message. Search it by words, by student (whole email or part of one), by site and by dates. **Only admins** can
  open it (not counselors or teachers).
- **Export (admins only)**: two buttons export whatever the search matches, for one student or the whole school, as a
  CSV file that opens in Excel or Google Sheets:
  - *Every row*: date, time and time zone, student email and name, class, AI site, message, and whether the safety
    check flagged it.
  - *Summary per student*: messages, days used, first and last use, flagged count, and a column per AI site. A good
    start for a parent report on AI use.
  Every export is written to the activity log (who, what and which filters).
- **Alerts → Student lookup** (counselors and admins): type a student's name or email, pick the student, and see
  every kept search and AI chatbot message of that one student in one list, newest first, with an Export CSV button
  for that student. Counselors can only open one student at a time (never the whole-school lists), and every student
  opened or exported is written to the activity log.
- **Search history** works the same way: Filters → Searches records searches (off until switched on, kept forever by
  default, "Keep searches" sets a shorter time), and Alerts → Search history searches and exports them.
- The AI check's "What was sent" list records only how many chatbot messages went in each batch, not their text.

## For developers

Server: `server/src/prompts.ts` (sites, settings, storing, word-list check, pruning), `server/src/records.ts` (the
History tabs and CSV export, `/api/records/...`), `server/src/keep.ts` (how long histories are kept), the prompt pass in
`server/src/ai-check.ts` (`checkPrompts`), `onAiPrompt` in `server/src/index.ts`, migration 22 (`ai_prompts`,
`concerning_log.prompt_id`). Extension: `extension/aiprompts.js` (content script), the "AI chatbot prompts" section of
`extension/background.js`. The site list lives in three places that a test (`prompts.test.ts`) keeps in step:
`AI_SITES` in prompts.ts, the `aiprompts.js` matches in `extension/manifest.json`, and `AI_HOSTS` in background.js.
