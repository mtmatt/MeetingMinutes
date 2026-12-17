## Quick start {#start}

Minutes turns a recording of a meeting into a transcript you can search, then sets it out as minutes from a template you choose. There are four steps from recording to minutes:

1. **Add a recording.** Press “{{nav.add}}” at the top right, and upload a file or record in the browser.
2. **Wait for the transcript.** Once the recording is sent you can leave; the server carries on. The library shows its progress, and when it is done its status becomes “{{status.ready}}” (then “{{status.summarized}}”, when a summary is written automatically).
3. **Read it and name the speakers.** Click any sentence to play from there, and once you can tell who is talking, change “Speaker 1” to their name.
4. **Write a summary and export it.** Choose a template, and the model writes the points, decisions and action items; download them or put them in Google Docs.

The first time you sign in, a guide appears above the library and takes you through these steps for real (an account that needs a plan has one more first, buying it), showing the one you have reached.

![The first-use guide above the library: “Buy a plan” is done, step 2 “Add your first recording” is open, with buttons to upload a recording or record a meeting](guide.webp)

The guide follows you from page to page, says what to do on each, and outlines the thing to click.

![The guide on a meeting page: step 2, read the transcript and name the speakers; “Speaking time” below is outlined](guide-meeting.webp)

## Adding a recording {#add}

Press “{{nav.add}}” at the top right. There are two ways:

- **{{nav.addUpload}}**: you already have an audio or video file.
- **{{nav.addRecord}}**: the meeting is about to begin, and you record it with this site.

![The “New recording” menu: upload a recording (an audio or video file), or record a meeting (a microphone, or the tab of an online meeting)](add-menu.webp)

Dropping a file anywhere on the library also takes you to the upload page with it.

### Uploading a file {#upload}

1. Drop the file on the dashed box, or use the link in it to choose one from your computer. The usual audio and video formats all work: MP3, M4A, WAV, FLAC, OGG, MP4, MOV, MKV, WEBM and more. The size limit is on the last line of the box.
2. Fill in “{{upload.meetingTitle}}”. Once a file is chosen, the date and time are set to when the file was last changed; if that is not when the meeting took place, correct it, and it will be easier to find in the library.
3. Press “{{upload.submit}}” at the foot of the page.

![The new recording page: step 1 chooses between uploading a file and recording, above the dashed box for a file; step 2 has the title and the date](upload.webp)

Keep the tab open while the file uploads. A dropped connection is retried by itself; if it still fails, “{{upload.retry}}” carries on from where it stopped rather than starting again. Once the upload is done you can leave: the transcribing happens on the server.

> A video file is only used for its sound. Whether the site keeps the picture, and for how long, is stated on the upload page.

### Recording in the browser {#record}

In step 1 switch to “{{upload.modeRecord}}” and choose where the sound comes from:

| Source                     | For                                                              | What is recorded                                 |
| -------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| {{recorder.sourceMeeting}} | A meeting held in a browser tab: Google Meet, Teams and the like | The other people in the tab, and your microphone |
| {{recorder.sourceMic}}     | A meeting in a room, or just what this computer hears            | What the microphone picks up                     |

![Recording: a choice of “Online meeting” or “Microphone”, the three steps of sharing a tab, switches for playing the tab's sound here and for capturing slides, and the “Start recording the meeting” button](record.webp)

To record an online meeting:

1. Join the meeting in another tab first, then come back here and press “{{recorder.startMeeting}}”.
2. The browser opens its sharing window: choose the **tab** the meeting is in, tick “Also share tab audio”, and press “Share”. Without that tick the shared tab has no sound and the recording does not start.
3. Once recording, the page shows two level meters (the meeting, and your microphone) that move when someone speaks. If they are moving, it is being recorded.
4. When the meeting ends press “{{recorder.stop}}”, give it a title, and press “{{upload.submit}}”. To cut parts out first, see [Editing before you upload](#trim).

A few things worth knowing:

- **Recording an online meeting needs Chrome or Edge on a computer.** Other browsers, and phones, can only record the microphone.
- **Wear headphones.** Otherwise the microphone records the speakers' sound a second time and the transcript repeats sentences.
- **The tab's sound can be turned on and off while recording.** When you do not want to hear the meeting, turn on “{{recorder.silentTabNow}}” under the meeting's sound, and turn it off to listen again. The recording is the same either way. If the tab was playing when the recording started, the first time asks you to choose the tab again; after that it switches at once.
- **Only sound is kept.** The browser asks you to “share a tab” so that its sound can be taken; the picture is not recorded (unless you turn on “{{slides.option}}”: see [Slides](#slides)).
- **The recording is saved in this browser every 5 seconds.** If the tab is closed by mistake, the computer crashes or the connection drops, go back to “{{nav.addRecord}}”: the recording not yet uploaded is listed there, to restore and upload. It is deleted from the browser only once it has uploaded.
- **Tell everyone in the meeting before you record.**

### Editing before you upload {#trim}

A recording made in the browser can have parts cut out before it is uploaded, such as the small talk before the meeting, or something that should not be on record. Press “{{trim.open}}” next to the recording:

1. Drag across the waveform to choose the part to cut. You can also play to a moment and make it the start or the end, or type the times. Zoom in first when the recording is long.
2. Press “{{trim.cut}}”. For the beginning and the end there are “{{trim.cutBefore}}” and “{{trim.cutAfter}}”.
3. Press “{{trim.play}}” to listen: what is cut is skipped. To take a cut back, press “{{trim.restore}}” in the list below.
4. Press “{{trim.apply}}”, then upload as usual.

The editing is done in your browser and **what you cut is never uploaded**: the transcript, the summary and the hours used are of what is left. Slide pictures that were only on screen during a part you cut go with it. Until you upload, “{{trim.open}}” lets you restore it; once the upload succeeds the whole recording is deleted from the browser, and what was cut is gone. To keep it, press “{{upload.downloadRecording}}” before you edit.

A file you chose yourself (not recorded here) cannot be edited before uploading for now.

### The summary {#upload-summary}

“{{upload.autoSummary}}” is on to begin with: the summary is written as soon as the transcript is done, so you need not come back to ask. Choose the template nearest to this meeting; you can write another version with a different one at any time.

![The summary settings on the new recording page: the switch for an automatic summary, and the templates](upload-summary.webp)

| Template                           | What it writes                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| {{builtin.builtin-minutes.name}}   | Formal minutes: a summary, the discussion of each topic, decisions, action items, open questions |
| {{builtin.builtin-actions.name}}   | Only what people undertook to do: who, what, by when                                             |
| {{builtin.builtin-brief.name}}     | For someone who was not there: the points, decisions, risks and requests                         |
| {{builtin.builtin-detailed.name}}  | Full notes by topic, with times and the quotes that matter                                       |
| {{builtin.builtin-decisions.name}} | Each decision: its background, the options weighed, the reasons, who owns it                     |
| {{builtin.builtin-lecture.name}}   | Talks and classes: concepts, definitions, examples and review questions                          |

“{{upload.outputLanguage}}” is the language the summary is written in, whatever language the meeting was held in. To say a little more (“list everything said about the budget”, for instance), open “{{upload.customPrompt}}” and write it there.

### Transcription settings {#settings}

Open “{{upload.step3}}” at the foot of the page. The defaults suit most meetings; these are the cases for changing them:

![Transcription settings: the meeting's language, the number of speakers, whether exports name them, vocabulary, and the form of Chinese text](upload-settings.webp)

- **{{upload.language}}**: “{{lang.auto}}” copes with speech that mixes Chinese and English. When the whole meeting is in one language, naming it is steadier.
- **{{upload.speakers}}**: when you know how many people speak, choose “{{upload.speakersExact}}” and give the number, and two people who sound alike are not merged into one. When unsure, choose “{{upload.speakersRange}}” and make it generous.
- **{{upload.exportSpeakers}}**: turned off, files exported from this meeting do not say who spoke (the transcript on screen still does): see [Exporting](#export). Your account remembers your last choice, and the next recording you add, on any device, starts with it; a preset that holds this setting, when applied, decides instead.
- **{{upload.vocabulary}}**: the names, products and abbreviations this meeting will use, so that they are more likely to be written correctly. Those you use often can be kept as a list and added with one click: see [{{nav.glossaries}}](#glossaries).
- **{{upload.script}}**: affects Chinese only; English is left as it is.

### Presets {#presets}

When the same kind of meeting needs the same settings every time, set them, then press “{{presets.saveAs}}” at the top of the page and give them a name (“Weekly meeting”, say). Next time choose it under “{{presets.label}}” and the language, speakers, whether exports name them, vocabulary and summary template are filled in at once; a preset can also be marked to be applied by itself whenever you add a recording.

## The library and progress {#status}

“{{nav.library}}” is the first page after signing in: all your meetings, newest first, grouped by month. At the right of each row is its status:

![The library: meetings by month, each with its date, title, time, length, number of speakers, language and status; one failed, with “Upload again” and “Delete” under it](library.webp)

| Status                 | Meaning                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------- |
| {{status.queued}}      | Received, and waiting for a GPU                                                         |
| {{status.processing}}  | Being worked on; the stage and progress are shown beside it                             |
| {{status.ready}}       | Ready to open and read                                                                  |
| {{status.summarizing}} | The model is writing the summary                                                        |
| {{status.summarized}}  | Transcript and summary are both done                                                    |
| {{status.failed}}      | Not finished; the row says why and offers “{{library.retry}}” or “{{library.reupload}}” |

How long transcribing takes depends on the length of the recording and on the queue; it is usually a few minutes. You need not stay on the page meanwhile: the library and the meeting page both update by themselves.

![A meeting being transcribed: the stage it is at (telling the speakers apart) and its progress, with a note that you can leave the page](processing.webp)

### Searching {#search}

The search box at the top right of the library looks in **titles** and in **what was said**. Under each meeting found is the sentence and when it was said; opening it goes straight there.

![Searching the library: the meeting found shows when the words were said and the sentence, with the words marked](search.webp)

## The transcript and the speakers {#transcript}

Click a meeting in the library to open its page: the transcript at the left, the summary at the right, the player at the foot. On a narrow screen the transcript and the summary become two tabs at the top.

![A meeting page: the title and facts about the meeting; below, speaking time and the transcript at the left, the summary at the right, the player at the foot](meeting.webp)

### Listening as you read {#player}

- **Click any sentence** to play from it. Clicking the time at its left does the same.
- While playing, the sentence being said is marked; with “{{meeting.follow}}” on, the page scrolls to it.
- The player at the foot goes back or forward 15 seconds and changes the speed. On the keyboard, Space plays and pauses, and the left and right arrows go back and forward.
- “{{meeting.searchTranscript}}” looks in this meeting only.

![The top of a transcript: speaking time and each person's share, then the search box and the switches for slides and following playback, then the transcript with times and speakers](transcript.webp)

### Naming the speakers {#speakers}

In a new transcript the speakers are “Speaker 1”, “Speaker 2”. Click a name under “{{meeting.speakingTime}}” to change it:

1. If you are not sure who it is, press the headphones beside the name first and listen to a few things they said.
2. Click the name, type the person's real name, and press Enter.
3. That speaker is renamed throughout the transcript, and summaries already written are updated too (in the few cases where a name cannot safely be replaced, the summary asks you to confirm).

![Renaming a speaker: the name under “Speaking time” becomes a field, and their first words can be played below to check who it is](speaker-rename.webp)

The voice of someone you have named is remembered, and their name is filled in when they speak in later recordings: see [Voices](#voices).

When a passage is given to the wrong person, click the speaker's name at its left and choose the right one, or add a speaker; the whole passage changes.

### Correcting the text {#edit}

**Double-click** a sentence (or press the pencil at its right) to change it; Enter saves, Esc cancels. A sentence you changed has a dotted line under it. The pencil beside the title renames the meeting.

### Transcribing again, and telling the speakers apart again {#redo}

The “⋯” menu at the top right has the ways to redo things:

![The menu at the top right of a meeting: transcribe again, undo the AI corrections, tell the speakers apart again, delete the recording](meeting-menu.webp)

- **{{diarize.resplit}}**: when the speakers are wrong, such as two people taken for one, or only one found. Saying how many there really are usually does much better.
- **{{meeting.retranscribe}}**: recognises the whole recording again with the settings it had, for instance when the first result was poor, or to add AI corrections afterwards.

Both go through the whole recording again, which takes a few minutes, and the new result replaces text you changed by hand; transcribing again keeps the names of speakers that match. An account on a plan is charged the time again.

- **{{meeting.delete}}**: the recording, the transcript and every summary are deleted for good.

## Summaries {#summary}

When the transcript is done, “{{meeting.summary}}” at the right is ready. If the automatic summary was on when you uploaded, one is already there; if not, press “{{summary.generate}}”.

![The summary panel: the template and version used, then the summary, a slide, decisions with their times, and a table of action items](summary.webp)

- **The times are links.** Every time in a summary leads back to the recording: click it to play from there, and check what the model wrote.
- **Another version with another template**: press “{{summary.regenerate}}” and choose a different one. Earlier versions are kept; switch between them in the version menu under the title.
- **Changing it**: “{{summary.editMarkdown}}” in the “⋯” menu lets you edit the text.
- **Copying it**: the copy button beside the title copies the whole summary (as Markdown).
- To see how a version came to be written, open “{{summary.promptUsed}}” at the bottom.

![The dialog for writing a summary again: a choice of template and language; earlier versions are kept](summary-composer.webp)

> A summary is written by a model from the transcript. Where the transcript misheard, the summary is wrong too: check names, figures and dates against the times. Naming the speakers and correcting what was plainly misheard before writing the summary makes it much better.

## Exporting {#export}

Press “{{meeting.export}}” at the top right of a meeting:

![The export menu: the switch for naming the speakers at the top; the summary as .md (with the whole transcript if wanted) or .pdf, or copied to Google Docs; the transcript as txt, md, srt, vtt or json](export.webp)

| You want                                 | Choose                                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The minutes, to paste somewhere          | Summary (.md)                                                                                                                                                                                          |
| The minutes and the whole transcript     | {{summary.exportWithTranscript}} (.md)                                                                                                                                                                 |
| A file to print or send, with the slides | {{slides.pdfTitle}} (.pdf)                                                                                                                                                                             |
| A Google Doc                             | {{summary.googleDocs}}                                                                                                                                                                                 |
| The transcript as plain text             | Plain text (.txt)                                                                                                                                                                                      |
| Subtitles for a video                    | Subtitles (.srt) or WebVTT (.vtt)                                                                                                                                                                      |
| Something for another program            | JSON (.json)                                                                                                                                                                                           |
| The recording itself                     | “{{meeting.exportMedia}}” at the bottom of the menu; “{{meeting.exportMediaCompact}}” once the recording has been reduced to its sound, and absent once it has been deleted after its retention period |

With several versions of a summary, the one on screen is exported.

“{{meeting.exportSpeakers}}”, at the top of the menu, starts as it was set when the recording was added (on, unless you changed it). Turned off, each passage of an exported transcript keeps its time but not who spoke, and the meeting's details at the head of a file do not list the speakers; this holds for every format in the menu. A summary's own text is what the model wrote, and names in it are not taken out. The choice stays with the meeting, on whatever device you open it; it can also be made when the recording is added (see [Transcription settings](#settings)).

**Google Docs** works in one of two ways, and the menu says which: where the site is connected to Google, a new document is made in your Drive; where it is not, the summary is copied with its formatting, to paste into a new Google Doc.

## AI corrections {#refine}

Speech recognition often mishears names, terms of art and English words in the middle of Chinese. “{{refine.menu}}” has a model read the whole transcript, work out what the meeting was about, and correct the misheard words passage by passage. It changes words, not sentences, and leaves sentences you edited alone.

It appears only where the administrator has turned it on. There are two places to use it:

- When adding a recording, turn on “{{refine.uploadSwitch}}”: the transcript is corrected as soon as it is done, and the summary is written after that.
- “{{refine.menu}}” in the “⋯” menu at the top right of a meeting.

Afterwards a note above the transcript says how many sentences changed, and those sentences are underlined. Press “{{refine.review}}” to go through them one at a time:

![Reviewing the AI's corrections: what was heard is struck through, what it was changed to is marked, with buttons to accept or put back the original](refine.webp)

- What was heard is struck through; what it was changed to is marked.
- ✓ accepts the correction of that sentence, ↺ puts the original back.
- If all is well press “{{refine.acceptAll}}”; if not, “{{refine.undoAll}}”.

## Slides {#slides}

When a meeting has slides, turn on “{{slides.option}}” and a picture is kept each time the slide changes:

- **An uploaded video**: its frames are compared in your browser, and only these pictures are uploaded.
- **A recorded online meeting**: the tab you share is compared as you record. Only the pictures are kept; no video is recorded.

The pictures sit in the transcript at the time they appeared; click one to enlarge it. They are also in a row above the transcript: there, clicking one plays from that time, and the button in its corner enlarges it. When the same slide was kept several times, “{{slides.dedupe}}” clears the repeats.

Where the summary model can read pictures, it reads these when writing a summary and puts the useful charts in it; a PDF export carries them too.

## Templates, terms and voices {#lists}

“{{nav.templates}}”, “{{nav.glossaries}}” and “{{nav.voices}}”, at the top of the page, are what you reuse from one meeting to the next.

### Prompt templates {#templates}

A template is the instruction given to the summary model: which sections to write, in what tone, in how much detail. The six built in cannot be changed, but “{{templates.duplicate}}” makes a copy to adapt, and “{{templates.new}}” starts one from nothing. Your own appear beside the built-in ones wherever a summary is written.

![The templates page: the built-in templates and your own at the left, the chosen one's name, description and prompt at the right](templates.webp)

### Term lists {#glossaries}

Keep the names, products, course titles and abbreviations that come up often as lists, one term a line. When adding a recording, one click on a list's name under “{{upload.vocabulary}}” adds all of it, and speech recognition is more likely to write the words correctly.

![The term lists page: the lists at the left; at the right a list's name and its terms, one a line](glossaries.webp)

What belongs in a list are words that **recognition gets wrong and you know how to write**: colleagues' names, a company's code names for projects, the terms of a trade. Ordinary words need not be listed.

### Voices {#voices}

When you name someone in a transcript, their voice is remembered under that name. In later recordings:

- a speaker who sounds very like them is **named automatically** and marked “by voice”; click to confirm, or to say it is not them;
- one less certain is only **suggested**, for you to decide;
- only names you gave or confirmed are learnt from, so a wrong guess does not make the next one worse.

![The voices page: the switch for recognition and how it works; below, finding voices in earlier recordings](voices.webp)

On the “{{nav.voices}}” page you can:

- turn off “{{voices.enabled}}”: nobody is named automatically, and no new voices are remembered;
- press “{{voices.scan}}”: the people you named before are remembered too, and speakers still called “Speaker N” in earlier recordings are recognised;
- use “{{voices.merge}}” when one person has been given two names, and “{{voices.delete}}” to stop recognising someone.

Voices are used for your own recordings only, never shared with other people's.

## Plans {#plan}

<!-- only: prepaid -->

An account you created yourself needs a plan in effect to transcribe and summarise. An account an administrator invited uses the site free of charge and has nothing to buy.

What your plans have left is shown at the top right; click it, or open “{{nav.billing}}” from the account menu.

![The plans page: the time your plans have left, how transcription and summaries are counted, and each plan's remaining time and end date](billing.webp)

- **How it is counted**: transcription by the length of the recording, to the second; a summary, and an AI correction, by the amount of text the model reads and writes, converted to the same amount of transcription time. All draw on the same plan.
- **Only finished work counts**: a failed transcription is not charged. Transcribing again is charged again.
- **Set aside first, settled after**: before work starts its cost is estimated and set aside; when it is done, what it really used is taken and the rest goes back to the plan.
- **A plan runs for a fixed period** and does not renew by itself. What is unused when it ends is not kept. With several plans, the one ending first is used first.
- **Without enough left**, a recording is not transcribed and nothing is taken. The upload page says how much is missing before you send it: buy a plan, then send it. For a recording already uploaded that failed for this reason, press “{{library.retry}}” in the library, with no need to upload again.

Payment is made on ECPay's page; this site never handles your card number. The full prices and terms are under [Plans and prices](/pricing).

## Your account {#account}

Click your name at the top right to open the account menu:

![The account menu: theme (system, light, dark), language (繁體中文, English), settings, announcements, usage, plans, help, sign out](account-menu.webp)

- **{{nav.theme}} and {{nav.language}}** are changed in the menu and stay with your account, on whatever device you sign in.
- **{{nav.announcements}}**: what the administrator has posted, such as maintenance times and new features. A red dot on your picture means there is one you have not read.

The “{{nav.usage}}” page sets out how much you have transcribed and how many summaries were written, over the period you choose.

![The usage page: for the period chosen, the time used, the recording transcribed, the summaries written and the size of the library, above a chart by day](usage.webp)

The “{{nav.settings}}” page:

![The settings page: the display name in your profile, and the language, theme and interface under preferences](settings.webp)

- **Email**: once set and confirmed, you can reset a forgotten password yourself, and payment receipts are sent to it.
- **{{retention.title}}**: recordings can be deleted by themselves some time after they are transcribed. The transcript, speakers and summaries stay, but the recording can then no longer be played, downloaded or transcribed again.
- **{{settings.sessions}}**: the browsers signed in to your account; sign out any you do not recognise. Changing your password signs out every other device.
- **{{settings.newUi}}**: turn it off here to go back to the earlier interface.

### Where your data goes {#privacy}

“{{privacy.title}}” at the foot of the new recording page states what this site does at present: where speech is recognised, which model writes summaries, and whether a transcript leaves the server. Sites are set up differently, so go by what is written there.

## Common questions {#faq}

### It stays at “{{status.queued}}”

No GPU is free at the moment. When other recordings are ahead of yours, it waits its turn; if nothing has moved for a long time, the computer that transcribes may be switched off: ask the administrator.

### The transcription failed

The row in the library gives the reason and what to do:

- **The file cannot be read**: it may be damaged, or the recording was not saved whole. Export it again from the app or device it came from, and upload it again.
- **It was interrupted**, or **the GPU ran short of resources**: press “{{library.retry}}” in a few minutes; there is no need to upload again.
- **The plan did not have enough left**: buy a plan, then press “{{library.retry}}”.

### Only one speaker was found, or two people were merged

When the number of speakers is worked out automatically, people who sound alike can be taken for one. In the meeting's “⋯” menu choose “{{diarize.resplit}}” and give the real number.

### An online meeting was recorded without the other people

When sharing, choose the meeting's **tab** (not a window or the whole screen) and tick “Also share tab audio”. If what is shared has no sound, the recording does not start, and the page asks you to choose again. If the meeting's level meter stays still for a long time while recording, that tab is sending no sound just then: check that someone in the meeting is speaking and that the tab is not muted; if it still does not move, stop, start again and share the tab again.

### Names and terms keep coming out wrong

Three things, which work together: put the words under “{{upload.vocabulary}}” when adding the recording; use “{{refine.menu}}” afterwards (where the site offers it); and correct by hand what is still wrong. Correct the transcript first, then write the summary.

### The tab was closed in the middle of recording

Go back to “{{nav.addRecord}}”: recordings not yet uploaded are listed at the top of the page, and “{{recorder.useRecording}}” restores one to upload. They are only there in the browser the recording was made in.

### The summary is not what I need

Write another version with a different template, or add what you want under “{{upload.customPrompt}}”. If you often need the same shape, go to “{{nav.templates}}”, copy a built-in template and make it your own.
