# AI chatbot prompts (safety alerts)

Settings → Safety alerts → **AI chatbot prompts** lets the safety alerts look at what students send to AI chatbots
(ChatGPT, Claude, Gemini, Copilot, Perplexity, Character.AI and the other sites listed there) on school Chromebooks.

**It is off by default. Before you turn it on, your school must tell students and parents** (guardians) that messages
students send to AI chatbots on school devices are read and checked for safety: for example in the acceptable use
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

## What is kept

- **Messages that aren't flagged:** nobody can read them (there is no page for them), and they are deleted after the
  days set in Settings (1 to 30, default 7). Turning the feature off deletes them at once.
- **Flagged messages:** kept as long as their safety alert ("Keep the log" in Safety alerts), then deleted with it.
- The AI check's "What was sent" list records only how many chatbot messages went in each batch, not their text.

## For developers

Server: `server/src/prompts.ts` (sites, settings, storing, word-list check, pruning), the prompt pass in
`server/src/ai-check.ts` (`checkPrompts`), `onAiPrompt` in `server/src/index.ts`, migration 22 (`ai_prompts`,
`concerning_log.prompt_id`). Extension: `extension/aiprompts.js` (content script), the "AI chatbot prompts" section of
`extension/background.js`. The site list lives in three places that a test (`prompts.test.ts`) keeps in step:
`AI_SITES` in prompts.ts, the `aiprompts.js` matches in `extension/manifest.json`, and `AI_HOSTS` in background.js.
