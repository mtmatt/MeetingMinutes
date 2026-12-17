# Features in detail

How the individual features work, for people running the site. The short list is in the [README](../README.md#features).

## Term lists

**Terms** (next to Templates) keeps named lists of the names, products, courses and acronyms that come up in someone's meetings. On the upload page, under **Transcription settings → Terms**, each list is a button that adds its terms to the recording's vocabulary (or takes them out again), and terms typed there can be saved as a new list. The vocabulary is what speech recognition is given, so these words come out spelled right. Each person sees only their own lists (at most 100, of up to 2,000 characters each).

## Presets for adding a recording

Settings people reuse can be kept as named presets: the language, the number of speakers, the vocabulary (names and terms the recogniser should spell your way, such as `NTU COOL、資工系`), the script, and whether and how to summarise. On **New recording**, choose a preset to fill all of them in; after changing settings, **Update** keeps them in that preset, or **Save as preset** makes a new one. The preset marked default is filled in whenever the page opens. **Settings → Presets** lists them, to change the default, rename or delete one. Presets are per person (up to 30), and changing one never touches recordings already added.

## Help page and first-use guide

`/help` (**使用教學**, in the account menu and the landing page's footer) explains the site to the people using it, with pictures of it, in Traditional Chinese and English, and can be read without signing in. Its section about plans is left out for accounts that never pay.

A new account is also walked through its first recording by a **guide**: on the library, the steps (buy a plan, for accounts that pay; add a recording; read the transcript and name the speakers; write a summary; export) with the next one opened, and on the pages where a step is done, one line about what to do there, with what to click outlined. Steps are ticked from what the account holds (a plan, a recording, a summary), so nothing already done is asked for; reading the transcript and exporting are gone past with a button. The state is kept with the account, so the guide carries on in another browser, and can be closed at any time and started again from the foot of `/help`. Accounts that already had a recording when the guide arrived do not get it.

To change the help text, edit `frontend/src/help/zh-TW.md` and `en.md` (the two must keep the same sections and pictures; `bun run test` checks that, and that every button the text names exists). A button is named as `{{translation.key}}`, so renaming it in the app renames it in the help. The pictures are taken from the app itself with sample data:

```bash
bun run build && bun run helpshots          # every picture, in both languages
bun run helpshots --only summary             # those whose name contains "summary"
```

They are written to `frontend/public/help-shots/`, which is kept in the repository; take them again after a change to the pages they show, and look at them. `uicheck/helpshots.ts` lists them.

A short screen video is made the same way: `uicheck/helpvideo.ts` uses the app as a person would (pointer, clicks, a camera that moves in on the control being used, captions) to show how to leave the speakers out of a meeting's exports, once in each language. It needs `ffmpeg`.

```bash
bun run build && bun run helpvideo          # both languages
bun run helpvideo --lang zh-TW --out some/folder
```

It writes `uicheck/videos/<language>/export-speakers.mp4` (1920 × 1080, 37 seconds, no sound), which is not kept in the repository; the help page does not show the video. The steps and the captions are in the script; watch the result after changing either. If the story stops part way (a button it clicks was renamed), what was filmed so far and a picture of the page are left beside where the video would have been, named `-stopped`.

## Announcements

**Admin → Announcements** publishes notices to the people using the site: maintenance times, new features, price changes. Each has a title and a Markdown text (with a preview), an importance (normal, notice, urgent: blue, amber, red), who it is for (everyone signed in; everyone, which also shows it on the sign-in page; prepaid or free accounts; administrators only), and optionally a start and an end, so it can be scheduled ahead and expire on its own.

It appears as a banner under the top bar, the most urgent first, at once in every open tab, until each person closes it. Closing is remembered on the server, so it stays closed on their other devices; one marked **cannot be closed** stays until it ends. Everything stays on the **Announcements** page (in the account menu, with a count of unread ones, and a dot on the avatar), with past ones for 180 days. The admin list shows each one's state (scheduled, showing, ended) and how many of the people it is for have read it; editing one can show it again to those who had closed it.

## Performance (Admin → Performance)

Every API request's time, from arriving to the answer being ready, is counted per minute and per route (`GET /api/meetings/:id`, never the ids) into fixed time buckets, written to the database once a minute and kept for 30 days (`backend/src/services/perf.ts`); the event stream, which stays open, is left out, and so is the workers' API (`/internal/`), which they poll every few seconds. The page shows, for the last hour, day, week or month: the number of requests, p50, p95 and p99 response times and the server error rate; p50 and p95 over time; and a table by route (sortable by count, percentiles, longest or 5xx). Percentiles are read from the summed buckets, so they are close (within a bucket) rather than exact, and never above the longest request seen. It also shows how long the work people wait for takes: transcriptions (waiting in the queue, processing, and processing time per minute of recording) and summaries (waiting, writing), as p50, p95 and the longest.

### Load testing

`bun run loadtest 10 50 100` (on the server, in the repository) simulates that many people using the site at once, one level after another, 60 seconds each. It creates test accounts (`loadtest-001`…), each with three meetings of about an hour (transcript, four speakers, a summary; no recording), and has each person sign in and then, every 2–6 seconds, open the library, open a meeting, search, look at templates or term lists, and now and then rename a meeting or correct a sentence. For each step it prints the requests, failures and p50/p95/p99 response times, and removes the test accounts at the end. Nothing is transcribed or summarised, so it costs no GPU time or API fees; the requests also show in Admin → Performance.

```bash
bun run loadtest 50 --duration 120        # one level, two minutes
bun run loadtest 100 --think 0.5          # twice as busy (half the pause between steps)
bun run loadtest 20 --url https://minutes.example.com   # through the domain and reverse proxy
bun run loadtest --cleanup                # remove test accounts left by an interrupted run
```

By default it talks to this machine's server directly (`http://localhost:PORT`), which measures the app itself; `--url` goes through the domain and any proxy in front of it.

## Usage dashboard

**Usage** (in the account menu, at `/usage`) shows what a person used over the last 30 or 90 days (by day), 12 months or all time (by month): hours of recording transcribed, summaries and the tokens they read and wrote, and, on a prepaid account, what they used of the plans. The work is sorted by language, recording length, weekday of the meeting, summary template and summary model, with the meetings that used the most. It counts finished work (transcribing again counts again; failures are noted but not counted), in Taiwan time. A deleted meeting's work stays counted, under its title, so the dashboard still adds up to what was charged; the purchase page lists every charge too, marking those whose meeting was deleted. Deleting an account removes both.

Administrators can switch the page to any person, or to the whole site, which adds usage by person; **Admin → Users → ⋯ → View usage** opens it for one person.

## Sign-up and selling plans (ECPay)

By default only people an administrator invites have accounts, and everything is free for them. A site can also let anyone create an account and buy **service plans** through ECPay (綠界科技). A plan is a period of the service with an allowance to use in it, for example 30 days with 500 units (about six hours of meetings, summaries included). It starts when it is paid for, ends at the end of its last day (Taiwan time), and what is left then lapses; it does not renew, and it cannot be transferred or exchanged for money. This is a sale of a service, not a stored balance: payment services refuse to sell points or stored value (ECPay turned this site down for exactly that while it sold points), and the site never shows that word. Work uses a plan's allowance at rates the administrator sets:

- **Transcription**, by the minute of recording (default 1 unit a minute);
- **Summaries**, by the tokens the summary model reads (the transcript and instructions; about one token per Chinese character) and writes (defaults 0.1 and 0.5 units per thousand), since that is how hosted models are paid for.

A rate of 0 makes that kind of work free. To set it up:

1. **Email.** Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM` (see `.env.example`; with Gmail, `smtp.gmail.com`, 587 and an app password), restart, and send a test from **Admin → Sales**. New accounts must confirm their address before signing in, and "Forgot password" on the sign-in page then emails a reset link to anyone with a confirmed address (people can add one in **Settings → Email**).
2. **ECPay.** With `ECPAY_MODE=stage` (the default) payments go to ECPay's test system and nothing is charged; its test card is 4311-9522-2222-2222, any future expiry date, security code 222. For real payments, set `ECPAY_MODE=production` with your shop's `ECPAY_MERCHANT_ID`, `ECPAY_HASH_KEY` and `ECPAY_HASH_IV`. ECPay reports each payment to `PUBLIC_URL` (`/api/billing/ecpay/notify`), so it must be the site's public https address on port 443 (or 80); with the real shop nothing is on sale until it is, so the addresses ECPay is given never come from a request. Orders are tied to the shop they were made with: after moving from the test shop to the real one, old test orders are neither credited nor asked about with the real shop's keys (plans bought in the test shop stay in the accounts that bought them: take that allowance away in Admin → Members before selling for real).
3. **Admin → Sales.** Open sign-up, set the rates (the page shows what an hour's recording and its summary then use), add plans with a name (optional: "30 天方案" when empty), the days they last, their allowance and their price in NT$ (the page shows each one's price per unit and per hour of meeting), choose the ways to pay (card, ATM transfer, convenience-store code), write the terms of sale and refund policy (shown at `/terms`, readable without signing in; **Start from the template** fills in a draft with your rates and plans, to complete and have checked), and turn on **Sell plans**. The purchase page puts each plan in hours of meetings and a price per hour, summaries included, reckoned on one summary per hour of meeting (about 30,000 tokens read and 8,000 written, as measured on real meetings), and says so under the plans. An administrator's own account is free, so **Preview as a buyer** (on Admin → Sales, or on the purchase page) shows the page as a new paying account sees it, from the saved settings, with buying turned off; it shows the plans even before the sale is on. Buyers must tick that they agree to the terms, and that the plan starts at once so the 7-day withdrawal period does not apply, before they can pay; each order records when, and which version of the terms. What ECPay shows and the receipt says is the plan ("會議紀錄服務 標準方案（90 天）"), with the day it ends.

   Anyone can see what is sold without an account: visitors who are not signed in get a landing page at `/` (a static page in `frontend/public/welcome`, which fills in the live plans and prices from the server), the sign-in pages link to **方案與價格** at `/pricing`, which describes the service, the rates, every plan, the ways to pay, the terms and the seller. Payment providers such as ECPay ask for exactly this when they review a shop: give them the site's address. Plans show there as soon as they are added, marked as coming soon until **Sell plans** is on.

   **The seller.** Set `SELLER_NAME`, `SELLER_EMAIL` and `SELLER_PHONE` in `.env`: they are shown at the foot of the landing page, the pricing, terms, sign-in and purchase pages, and on `/pricing` under its own heading. ECPay checks that the sales pages show the same email or phone the seller verified with them, so use exactly those. (`ADMIN_CONTACT` is still the contact for people who need an account or forgot their password, and the fallback on `/pricing` when no seller is set.)

   The landing page's Chinese font (`frontend/public/welcome/fonts/noto-sans-tc-page.woff2`) holds only the characters the page uses, to stay small; a character added to the page's text must be added to it too, or it shows in a fallback font. Plan names typed on the admin page that use other characters show in that fallback on the landing page only.

How plans are used:

- Accounts that sign up themselves are **prepaid** and start with no plan. Invited accounts, and every account from before, stay **free**; an administrator can switch any account either way and add or take away allowance (Admin → Members → ⋯), for example after a refund made in ECPay's back office. Allowance added by hand does not end; allowance taken away comes from the plan ending first.
- Each plan bought is kept on its own, with what it has left and when it ends. Work uses the plan that ends first. Every five minutes, what ended plans have left lapses (an "expired" entry in the history); a person with work under way keeps it until that work is done, since its cost was set aside from it. Balances from before plans became one allowance that does not end.
- Before work starts, its cost is estimated and **set aside**, so several recordings or summaries at once cannot use the same allowance, and work the plans cannot cover is refused before anything is uploaded or sent to a model. The upload page shows what a recording will cost from its length; the summary dialog shows a summary's estimate.
- Only **finished** work is charged, by what it really used: a recording by its length, a summary by the tokens the model reported (the rest of what was set aside comes back). Failed or canceled work costs nothing; transcribing again is charged again. The worker is told the most audio the plans cover and stops before recognising speech when a recording is longer than the browser said; while it runs, all of that is set aside (the length the browser declared can be wrong), so a summary or correction cannot use the same allowance meanwhile. An automatic summary the plans cannot cover is shown as failed, with the reason.
- The **Plans** page (方案與購買) shows each plan with what it has left and the day it ends (marked when that is within a week), and lists every purchase, use and lapse with what was left after it (recording length or tokens read and written).
- An order starts its plan once, when ECPay's notification arrives with a valid signature (CheckMacValue), the shop's id and the order's amount (the database also refuses a second purchase entry for one order). A notification with a bad signature is refused and the administrators are alerted; it does not count towards blocking the address, since it would shut out ECPay itself while the keys are wrong. Allowance added or taken away by hand is also written to the security log. For ATM and store payments, the account or code to pay to is shown on the Plans page until the money arrives. If a notification was missed, **Check again** asks ECPay (QueryTradeInfo).

Selling in Taiwan has obligations this software does not handle for you: depending on whether you sell as a business, registration and e-invoices (電子發票), and under the Consumer Protection Act clear terms on who the seller is and on refunds. Check with an accountant before taking real payments.

## Recording meetings in the browser

**New recording → Record a meeting** offers two sources:

| Source         | Captures                                                                                                                         | Browsers                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Online meeting | The shared meeting tab (other participants) plus your microphone, or the tab alone when the microphone is set to _No microphone_ | Desktop Chrome, Edge and other Chromium browsers |
| Microphone     | Only the microphone                                                                                                              | Any modern browser                               |

To record Google Meet:

1. Start the recording.
2. Pick the Meet tab in the share dialog.
3. Turn on **Also share tab audio**.

With _No microphone_, the browser never asks for the microphone, and your own voice is not recorded, since the meeting tab does not play it back. You can still add the microphone during the recording.

**Hearing the tab or not, while recording.** Chrome can keep a shared tab quiet on the computer that records it, but decides that when the tab is shared: `applyConstraints` afterwards reports success and changes nothing. So a tab shared with _Don't play this tab_ stays suppressed by the browser, and the switch on the recording page plays its captured sound from the Minutes page, or not. This goes to the system's default output, even if the meeting itself plays to another device. A tab that was shared playing normally is left to the browser; muting it opens the share dialog once more (the recording goes on), and from then on it switches at once.

Wear headphones, so the meeting audio from your speakers is not picked up a second time by the microphone. Echo cancellation is on, but headphones are more reliable.

A few limits to know about:

- **HTTPS is required.** Browsers only allow audio capture on HTTPS pages, or on `localhost`.
- **Firefox and Safari** cannot capture tab audio, so they only offer microphone recording.
- **Recording continues in the background.** You can switch tabs, but if you close the Minutes tab, recording stops. What was already recorded is kept locally and can be restored.
- **Tell participants** before you record.

### Editing a recording before it is uploaded

A recording made in the browser has an **Edit** button once it is stopped (or restored): choose parts on the waveform, by time or by playback position, and cut them. It all happens in the browser (`frontend/src/components/RecordingEditor.tsx`, `lib/audioCut.ts`), so what is cut never reaches the server, and the length that is checked and charged is the shortened one. The compressed packets are copied without those inside a cut ([Mediabunny](https://mediabunny.dev), loaded only for this): nothing is encoded again, a cut is exact to within about 0.03 s, and a 3-hour recording is cut in under a second, its waveform drawn in about 12 (on an Apple silicon Mac). Slides move with the sound. While recording, it is noted when each kept picture was on screen; one that was never up during a part that is kept is left out, and so is one that cannot be told (after a crash only the moment it was taken is known). An unfinished upload of an earlier version is deleted from the server before the cut one is sent (they are remembered with the recording); one that had in fact arrived is deleted if the person says so.

The browser keeps the whole recording, and which parts were cut, until the upload succeeds: cuts can be taken back until then, and a recording restored after the page was closed is cut the same way. Uploaded files cannot be edited.

## Slides from videos and shared tabs

People can have Minutes keep a picture of what was on screen each time it changes a lot, as when a slide changes. The pictures are picked **in their own browser**: only the pictures are uploaded, never the video for this.

- **A video file**: turn on **Capture slides** under the file. The browser steps through the video (one frame a second for up to an hour, then every two or three seconds), in the background while the rest of the form is filled in. The slides found are shown as thumbnails; any can be removed before uploading. They are sent after the recording and before it is marked complete, so the automatic summary has them.
- **An online meeting recorded in the browser**: turn on **Capture slides** before starting. The shared tab is then captured at up to 1080p. A shared tab sends a frame only when its picture changes, so the newest frame is looked at twice a second on a clock kept in a Web Worker (a background tab's own timers are slowed down to once a minute), and the pictures are kept in the browser with the recording (restoring an interrupted recording restores its slides too).

Each frame is shrunk on the GPU with WebGL to a 320×180 picture (brightness, and a colour channel) and compared with the slide kept last (`frontend/src/lib/slideDetector.ts`). A slide is rarely the whole picture: in a Google Meet tab it sits among the meeting's tiles, often inside the Google Slides editor with its toolbar, thumbnails and notes. So the picture is cut into blocks and only the blocks that changed are looked at: if the text and lines that were there are gone, it is another slide; if things were only added (a bullet appearing), it is the same slide, kept as it finally looked. Blocks that keep changing (a camera, a speaking indicator, a clock) are learned and left out; a picture is kept once it has held still (transitions are waited out); a picture replaced by the next within 4 seconds was only the way there (a transition that stalled while a shared tab sent no frame, a video frame still sharpening after the change, a slide flicked past), so the next takes its place, and a slide flicked past on the way back to an earlier one is not kept at all; going back to an earlier slide keeps no second copy; black frames are skipped. Where the changes happen also tells where the slide is: once its border is found all round (by brightness or colour: a navy slide on Meet's near-black background differs in colour), the pictures are cut to the slide; when the border is unclear they are kept whole. Browsers without WebGL fall back to a 2D canvas.

On the meeting page the slides sit in the transcript where they appeared; click one to see it full size, page through them, play the recording from there, or delete it. They are stored apart from the recording (`data/slides/<meeting>`), so deleting the recording after its retention period keeps them with the transcript and the summaries.

**Summaries read the slides** when the summary model can read pictures: hosted models always (Anthropic, OpenAI, OpenRouter, Gemini), a model on your own server when **Admin → Summary model → Model reads pictures** is on (or `LLM_VISION=true`). Each slide is sent with the time it appeared, before the transcript, so the model can check names, numbers and terms against it. A long meeting summarised in parts gets each part's slides with that part (when they do not all fit beside it, an even spread of them, at most two fifths of the part); the transcript gives a long turn (a lecture) a new line with its time every minute or so, so the parts know when they are. At most 50 slides (spread evenly over the meeting) and 16 MB go into one summary, and every request stays within the configured context window, counting each picture as current Claude models do (28×28-pixel patches, up to 4,784 tokens for a 2560×1440 picture). They are paid for like the rest of what the model reads (a 1280×720 slide, what the browser sends, is about 1,200 tokens), the estimate shown before writing includes them, and the summary composer has a switch to leave them out. A model that turns out not to accept pictures writes the summary from the transcript alone.

**Looking at slides.** On the meeting page:

- **A row of all the slides** sits in the transcript's sticky toolbar, so it stays in sight while the transcript scrolls. The slide on screen at the playback time is marked and kept in view; a slide plays from when it appeared, and its corner button opens it large. The row folds away (remembered in the browser; folded by default on a phone).
- **In the transcript**, the slides that appeared before a paragraph are small pictures side by side (several in a row when they changed quickly), the one on screen marked. The **Slides** switch in the toolbar hides them, leaving the words alone (remembered in the browser).
- **On the player's bar**, a mark shows where each slide appeared; hovering shows the slide on screen at that moment, and pressing near a mark goes to the second the slide changed.

A slide opens at nearly the size of the window, from any of these, the summary, or the thumbnails on the upload and recording pages before anything is uploaded, with all the slides in a strip below it to go straight to one. A click enlarges it around the point clicked (another click fits it again), the wheel and two fingers zoom where they are, an enlarged slide is dragged to move it, and +, - and 0 zoom from the keyboard while the arrow keys page through the slides. On the upload and recording pages the thumbnails sit in rows, numbered with their time (while recording, the newest first and marked), with the rest behind **Show all** past two rows.

**Slides in the summary.** The model may show a slide where it helps the reader more than words would (a diagram, a table, a chart, figures): it writes `![description](slide:N)` on a line of its own, N being the slide's number in the prompt, and the server links it to the stored slide (`slide:<id>`, so it stays right when other slides are deleted). A number it was not shown is dropped, and so is any other picture in a summary. The meeting page shows the slide there, with its time; Markdown and Google Docs exports, which cannot fetch pictures behind the sign-in, get a line of text with the slide's time instead.

**Exporting as PDF** (Export → PDF: summary and transcript) lays out the summary with the slides it shows, then the transcript with every slide where it appeared (a new paragraph starts at each), and opens the browser's print dialog: choose **Save as PDF**. Doing it there keeps the text selectable and the Chinese fonts right without embedding several megabytes of font in the page.

Kept frames are held at up to 1920 pixels until the end (of the recording, or of looking through the video), then cut to the slide and saved as JPEG at quality 0.72, at most 1280 pixels on the longer side: typically 15–40 KB each, with slide text still sharp. Where the slide is is kept with an in-browser recording, so a restored recording is cut the same way. Limits: 300 slides a meeting, JPEG only, at most 1.5 MB and 2560 pixels a side each.

## How summaries are kept safe

Every model, local or hosted, gets the summary prompt as a plain chat request (system and user messages: instructions, meeting metadata, and the speaker-labelled transcript) with no tools offered, so a prompt injection in a transcript has nothing to act with. The prompt also tells the model to treat the transcript as untrusted data, but nothing relies on it obeying. A summary that contains a server credential (the worker token, `HF_TOKEN`, `LLM_API_KEY` or a provider's API key) is discarded, and no key is ever shown on a page.

## Exporting to Google Docs

Every summary's **Export** menu has a **Google Docs** section, for the summary alone or with the transcript appended. The document keeps the summary's headings, lists, tables and links, starts with the meeting details (date, length, speakers, which summary version), and every `[hh:mm:ss]` links back to that moment of the recording here (only its owner can open it).

How it works depends on whether `GOOGLE_CLIENT_ID` is set:

- **Set**: the document is created directly in the person's own Google Drive. The first time, Google asks them to sign in and allow access. They get a link to open the document.
- **Not set** (the default): the formatted summary is copied, and a button opens a new Google Doc to paste it into. This needs no setup and works on any address, including a bare IP.

### Setting up direct export

You need a Google Cloud project (free) and a domain name for the site: Google does not accept a bare IP address as a sign-in origin, so with [Option A](deploy.md#option-a-serve-https-directly-on-a-port-no-reverse-proxy) on an IP address, keep the copy-and-paste mode.

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project or pick one, open **APIs & Services → Library**, and enable the **Google Drive API**.
2. Open **Google Auth Platform** (formerly _OAuth consent screen_) and fill in the app name and support email.
   - **Audience**: _Internal_ if everyone uses one Google Workspace organisation. Otherwise _External_: either publish the app (**In production**), or keep it in _Testing_ and add each person as a test user.
   - **Data access**: add the scope `https://www.googleapis.com/auth/drive.file`. It is a non-sensitive scope, so Google does not need to review the app.
3. Under **Clients**, create an OAuth client of type **Web application**. Under **Authorised JavaScript origins**, add the site's address exactly as people open it, for example `https://minutes.example.com` (no path, no trailing slash). No redirect URI is needed.
4. Put the client ID in `.env` and restart the server:

   ```
   GOOGLE_CLIENT_ID=1234567890-abc123.apps.googleusercontent.com
   ```

Only the client ID is needed. There is no client secret to keep, because the server never talks to Google.

What this changes, and what it does not:

- **The summary goes from the browser straight to Google**, under the person's own Google account. The server never receives a Google token, and Google never receives anything from the server.
- **The `drive.file` permission only reaches files this site creates.** It cannot list, read or change anything else in the person's Drive. The token is kept in the open tab's memory for up to an hour and is never stored. People can withdraw the access at any time in their [Google account](https://myaccount.google.com/connections).
- **Headers**: with a client ID set, the Content-Security-Policy also allows Google's sign-in script and pop-up (`https://accounts.google.com/gsi/`) and Drive uploads (`https://www.googleapis.com`). `Cross-Origin-Opener-Policy` becomes `same-origin-allow-popups`, so the sign-in pop-up can hand the token back to the page. Google's script is loaded only when someone opens an Export menu, not on every page.
