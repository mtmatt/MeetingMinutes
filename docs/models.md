# Choosing and running the models

Which speech and summary models the service uses, how to compare them, and how to send transcription or summaries to an API instead. Installation is in the [README](../README.md#installation).

## Choosing the ASR model (T4 on Modal)

The target is Mandarin–English code-switched meetings, with Traditional Chinese output, on a T4 (16 GB), the cloud GPU the service starts on [Modal](deploy.md#a-cloud-gpu-started-on-demand-modal) when there is work. Any NVIDIA GPU with enough memory, such as an RTX 4090 of your own, works as well.

| Option                               | Chinese                      | English                 | Code-switching                | Notes                                                                                                                                           |
| ------------------------------------ | ---------------------------- | ----------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Qwen3-ASR-1.7B** (chosen)          | AISHELL-2 WER **2.71**       | LibriSpeech 1.63 / 3.38 | strong; language ID per chunk | Apache-2.0 (2026). Accepts a text _context_ for names and jargon. Transformers and vLLM backends. About 5 GB of VRAM in bf16 (float16 on a T4). |
| Whisper large-v3 / turbo             | AISHELL-2 WER 5.06           | 1.51 / 3.97             | good                          | Tends to output Simplified. Known hallucination loops on silence.                                                                               |
| Breeze-ASR-25 (Whisper-v2 fine-tune) | tuned for Taiwanese Mandarin | good                    | good                          | Apache-2.0. Outputs Traditional Chinese. Compare it on your own meetings (below); still has Whisper's failure modes.                            |
| SenseVoice / Paraformer              | very fast, strong Mandarin   | weaker English          | weak                          | Better suited to Mandarin-only audio.                                                                                                           |
| Parakeet / Canary                    | –                            | best-in-class           | –                             | English only.                                                                                                                                   |

Qwen3-ASR-1.7B roughly halves Whisper-large-v3's Chinese error rate, keeps English at parity, and takes a vocabulary prompt, which matters for product names in meetings. The 0.6B variant exists if throughput matters more than accuracy.

Speaker diarization uses **pyannote `speaker-diarization-community-1`**. It improves on 3.1 for speaker counting (for example AliMeeting DER 20.3 vs 24.5). The worker takes each speaker turn, merges short same-speaker turns, splits long ones at quiet points (≤ 30 s), and transcribes those segments in batches. Segment boundaries become the transcript timestamps.

Both models together use roughly 6–8 GB (measured on an RTX 4090), well within a T4's 16 GB. Modal runs one GPU container at a time, so meetings are processed one after another; on machines of your own, each GPU runs one GPU session at a time, so two GPUs process two meetings in parallel. `ASR_BACKEND=vllm` (install with `--vllm`) gives higher throughput on long recordings.

Sources: [Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR), [Qwen3-ASR technical report](https://arxiv.org/abs/2601.21337), [pyannote community-1 benchmarks](https://github.com/pyannote/pyannote-audio).

### Comparing models on your own meetings

Published benchmarks are read speech or broadcast audio; what matters is your meetings. Every transcript line someone corrects on the site is a reference: what was really said at that moment. Two commands compare models on them:

```bash
# On the server: corrected lines and their recordings (meetings with at least 5 corrections, or name them)
bun run admin export-asr-eval ~/asr-eval [meeting id …] [--min-edited N] [--playback]
# Copy the folder to a GPU machine (an NVIDIA box or a Mac), then there:
scripts/worker.sh compare-asr ~/asr-eval --models qwen,breeze25
```

Each corrected segment's audio is given to each model in turn (one model in memory at a time), with the meeting's vocabulary as a hint, and the text goes through the same Traditional Chinese conversion as a real transcript. The score is the mixed error rate (MER) used for Chinese-English speech: each Chinese character and each English word or number is one unit; substitutions, deletions and insertions are counted against the corrected text, with punctuation, spacing, width and case ignored. The report gives MER and minutes of processing per hour of audio for each model, how many segments each got better, and the segments where they differ most; `segments.csv` has every segment and model side by side, and `summary.json` the totals.

Models: `qwen` (the worker's `ASR_MODEL`), `breeze25` ([MediaTek-Research/Breeze-ASR-25](https://huggingface.co/MediaTek-Research/Breeze-ASR-25): Whisper-large-v2 tuned for Taiwanese Mandarin and Mandarin-English switching, Apache-2.0), `breeze26` ([Breeze-ASR-26](https://huggingface.co/MediaTek-Research/Breeze-ASR-26): Taiwanese Hokkien, written as Mandarin characters, Apache-2.0), `whisper-v2`, `whisper-v3`, or any `whisper:<repo>` / `qwen:<repo>` on Hugging Face. `--limit 50` scores a few segments first; `--language zh` fixes the language for Whisper-type models instead of detecting it per segment.

Two things lean the result towards Qwen3-ASR: the references were corrected from its own transcripts, so a mistake nobody noticed counts as right for it; and segments longer than 30 s (Whisper's window) are left out. Numbers written as digits by one model and as characters by another (3 / 三) count as errors.

### Recognising speakers by voice

Naming speakers is the slowest part of tidying a transcript, so it only has to be done once per person:

1. **Name a speaker** in any transcript (click the name above the transcript). While you type, a panel below the name plays their turns, one clip of up to 15 seconds at a time: it opens on their first turn long enough to recognise the voice (the very first one is often just "OK"), and the arrows step through the others in order, with the words of each clip shown. Playing a clip keeps the cursor in the name field and the page where it is; the time stamp shows the clip in the transcript. The headphones beside a name (and the **by voice** / suggestion menu) open the same panel without renaming. Their voice is remembered under that name: the toast says so and offers _Undo_.
2. **In later recordings**, each speaker who still has a default name ("Speaker 2") is compared with the voices you have named:
   - a close match is named for you and marked **by voice** (依聲紋), with a menu to confirm it or to say it is someone else, which puts the previous name back;
   - a weaker resemblance is only **suggested** ("王小明?"), and the name changes only if you accept;
   - each person is given to at most one speaker per meeting, never under a name already used in that meeting, and two similar voices that are nearly tied are only suggested.
     Recognition runs before the automatic summary, so the summary is written with the recognised names; finished summaries are updated the same way as for a manual rename.
3. **Past recordings**: **Voices → Find voices in past recordings** remembers everyone you have already named in earlier transcripts and recognises the people still called "Speaker N" there. Recordings transcribed before this feature first get voice fingerprints from a background job (the meeting stays readable; nothing is transcribed again).

Only names you give or confirm become part of a voice: a guess you have not confirmed never changes what a person sounds like, so one wrong match cannot snowball. The **Voices** page lists each person with the recordings their voice was learned from. There you can remove a recording that was someone else, rename or merge people (for one person named two ways), forget a person, or turn recognition off. A person whose recordings sound like different people (for example a name like "Guest" used for several people) is flagged, because recognition with that name is unreliable.

How it works: the voice fingerprint is a speaker embedding from the model that the pyannote diarization pipeline already uses to tell speakers apart, so there is no extra model to download. For each speaker the worker embeds up to 48 windows of their speech (1–10 s each, longest first) and keeps the length-weighted mean direction. A new speaker's score against a person is the cosine similarity to the closest of that person's 20 most recent recordings, or to their average voice. The thresholds are `VOICE_MATCH_THRESHOLD` (default 0.6) and `VOICE_SUGGEST_THRESHOLD` (0.45). Speakers with less than `VOICE_MIN_SPEECH_SEC` (5 s) of speech are neither remembered nor compared. Fingerprints from a different embedding model are never compared, so changing `DIARIZATION_MODEL` starts the voices afresh.

Privacy: voices are per account and never compared across accounts. A voice fingerprint is a few hundred numbers derived from the recording, and it cannot be played back. It is kept with the person's profile even if the recording it came from is deleted, until you remove it or forget the person.

### GPU policy: models are loaded only when there is work

The worker supervisor that runs all the time never imports PyTorch or creates a CUDA context, so **an idle worker uses no GPU memory**. When the backend has a job, the supervisor starts a separate GPU process. That process:

1. loads the models (shown as _Loading models_ in the UI);
2. processes the job, and any other jobs already waiting, back to back;
3. exits.

Process exit is what guarantees all VRAM is returned, including the CUDA context that `torch.cuda.empty_cache()` cannot release. The cost is model-loading latency at the start of each busy period (typically tens of seconds from a warm disk cache). `MODEL_KEEPALIVE_SEC` (default `0`) can keep a session warm for a few seconds if you ever want to trade that off. GPU status on the admin page comes from `nvidia-smi`, which does not allocate VRAM.

One supervisor serves all the GPUs in `WORKER_GPUS`, and the admin page still lists each GPU as a worker. Before it claims a job, it asks `nvidia-smi` how much memory each idle GPU has free, including memory used by other programs, and starts the session on the GPU with the most. A GPU with less than `MIN_FREE_VRAM_GB` (default `8`, enough for both models) free is skipped; if every idle GPU is short of memory, jobs stay queued until one has room. When transcription goes through an API, only pyannote is loaded, and `MIN_FREE_VRAM_API_GB` (default `3`) applies instead.

## Transcribing through an API (OpenRouter)

Speech recognition can run on a hosted model instead of the worker's GPU. **Admin → Transcription** chooses, for everyone:

- **This server's GPU** (the default): Qwen3-ASR on the worker, as described above. Recordings never leave the server.
- **Transcription API**: the worker still decodes the recording, separates the speakers with pyannote and plans the segments exactly as before, then sends each segment (at most `MAX_SEGMENT_SEC`, 30 s, as a 16 kHz mono WAV) to the API, four at a time (`ASR_API_CONCURRENCY`). The recording is never sent as a whole, and speaker separation and voice recognition stay on the worker. Text comes back through the same Taiwan Traditional conversion, so Whisper's Simplified output is converted too.

Two kinds of service work, both through the OpenAI-style `POST …/audio/transcriptions` endpoint:

| Service                  | Address                                  | Models (examples)                                                                                                          | Key on the worker                                       |
| ------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **OpenRouter** (default) | `https://openrouter.ai/api/v1` (fixed)   | `qwen/qwen3-asr-1.7b` (the same model as on the GPU), `qwen/qwen3-asr-0.6b`, `openai/whisper-large-v3`                     | `OPENROUTER_API_KEY` (or `ASR_API_KEY`)                 |
| **OpenAI-compatible**    | any, ending in `/v1`; empty means OpenAI | OpenAI `whisper-1`, `gpt-4o-transcribe`; Groq `whisper-large-v3`; a vLLM serving `Qwen/Qwen3-ASR-1.7B` on your own machine | `ASR_API_KEY` (`OPENAI_API_KEY` for OpenAI itself only) |

To set it up:

1. Create a key at [openrouter.ai](https://openrouter.ai) and add it to the `.env` of every machine that runs a worker:
   ```
   OPENROUTER_API_KEY=sk-or-v1-...
   ```
2. Restart the worker (`scripts/restart.sh worker`).
3. In **Admin → Transcription**, choose **Transcription API**, OpenRouter, and a model, then save. The page shows, for each connected worker, whether it has a key; recordings already waiting are transcribed the new way.

Things to know:

- **Where the audio goes**: OpenRouter passes each segment to a company that runs the chosen model (for `qwen/qwen3-asr-1.7b`, providers such as DeepInfra), under OpenRouter's and that company's terms. The upload page tells people this before they upload; with the GPU option it says the recording stays on the server.
- **Price**: OpenRouter bills per second of audio. Its model pages listed `qwen/qwen3-asr-1.7b` at US$0.000008 per second (about US$0.03 per hour of recording) and `qwen/qwen3-asr-0.6b` at US$0.000003 per second, as found on 2026-11-22; check the model page before relying on it. Only speech is sent, so silence costs nothing.
- **Vocabulary**: the upload page's vocabulary list is sent as the request's `prompt`. Whisper uses it; whether another model's provider forwards it varies, so names and jargon may help less than with the local model.
- **Language**: the upload page's language becomes an ISO code (`zh`, `en`, `yue`, `ja`, `ko`); "auto" lets the service detect it. The detected language is shown when the service reports it (`verbose_json`); a service that refuses `verbose_json` is asked for plain `json`.
- **Failures**: a rejected key (401), no credit (402) or an unknown model (404) fails the recording at once with the reason, without retrying; rate limits (429, honouring `Retry-After`), server errors and network errors are retried up to five times per segment, and then the whole job is retried later like any other failure. A worker without a key for the chosen service fails the recording with which variable to set.
- **No GPU at all**: separate speakers on the CPU, or with pyannoteAI (next sections); the worker then needs no GPU, CUDA or torch.
- The key is read by the worker from its own environment and never passes through the web server, the database or a browser; workers report only whether they have one.

### Speaker separation on the CPU, and a worker without a GPU

**Admin → Transcription → Who separates speakers** offers three choices: pyannote on the worker's **GPU** (the default), the worker's **CPU**, or **pyannoteAI** (below). The CPU option is free and uploads nothing, and with the transcription API a worker needs no GPU, CUDA or torch:

```
scripts/install.sh --no-gpu        # Python packages without torch, Qwen3-ASR or pyannote
scripts/worker.sh check            # downloads the two CPU models (about 45 MB) into data/models/
```

- It runs [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (onnxruntime): pyannote's segmentation-3.0 model (ONNX, MIT licence) finds who speaks when in short windows, and a Mandarin-trained 3D-Speaker ERes2Net model embeds each piece. The pieces are then clustered into speakers. The same ERes2Net model makes the voice fingerprints. Both files come from sherpa-onnx's GitHub releases and are checked against pinned SHA-256 sums.
- Speed: on a 4-core test machine (Xeon 2.1 GHz), about 8 minutes per hour of audio with 4 threads and 16 pinned to a single core. Measure your machine with `scripts/worker.sh bench` (one thread; `--threads 1,2,4` compares counts, and `taskset -c 0 scripts/worker.sh bench` pins it to one core). Pass a file to time your own recording and see how many speakers it finds. `DIARIZATION_CPU_THREADS` sets the threads; the default is the number of cores, at most 8.
- Accuracy: lower than pyannote community-1 on a GPU or pyannoteAI precision-2. On sherpa-onnx's 4-speaker Mandarin sample it found the 4 speakers. With an automatic count it can split one person into two (on that sample repeated five times it found 6), so the speaker count or a range on the upload page helps most here. With a range, a count outside it is redone at the nearest allowed count. `DIARIZATION_CPU_THRESHOLD` (default 0.5; larger means fewer speakers) tunes automatic counting.

### Speaker separation by pyannoteAI

Speaker separation can also go to [pyannoteAI](https://www.pyannote.ai), the hosted service of the team behind pyannote (model `precision-2`). It is more accurate than the CPU option, but it is a paid subscription and the whole recording is uploaded. A worker set up for it needs, in its `.env`:

```
OPENROUTER_API_KEY=sk-or-v1-...
PYANNOTEAI_API_KEY=...             # from dashboard.pyannote.ai
```

How it works:

- The worker uploads the whole recording, as 48 kbit/s mono Opus, to pyannoteAI's temporary storage (its documentation says files are deleted within 48 hours, and results kept for 24), starts a diarization job with the speaker count from the upload page, and polls it. The answer is who spoke when; the worker then cuts the speech segments and transcribes them as before.
- Voice fingerprints, for recognising people across meetings, are computed on the worker's CPU with the same ERes2Net model as the CPU option, so switching between the two keeps everyone's voices. Nothing extra is uploaded for them. On a 4-speaker Mandarin sample, fingerprints of the same person scored 0.42 to 0.76 cosine similarity on 2 to 4 second clips and of different people at most 0.26, so the usual thresholds apply.
- Fingerprints from different models are never compared. After switching, **Voices → Find voices in past recordings** redoes the fingerprints of earlier meetings with the new model and relearns the people you named.
- Each worker reports what it can run. A worker installed with `--no-gpu` is handed transcriptions only while recognition is set to the API and speaker separation to the CPU or pyannoteAI. The admin page warns if no connected worker can run the chosen combination.
- The upload page tells people that the whole recording goes to pyannoteAI.
- Errors: a rejected key (401) or no credit (402) fails the recording with the reason; rate limits, server errors and network errors are retried, then the whole job is retried later rather than keeping a transcript without speakers.
- Price: third-party comparisons list precision-2 at about €0.10 per hour of audio; check pyannoteAI's pricing page.
- `scripts/worker.sh check` on such a worker prints what it can run, whether its keys are set, and downloads the voice model.

## Choosing the summary model

Summaries are written by a **local model** unless an administrator chooses a hosted API. **Admin → Summary model** sets, for everyone:

- **who writes summaries**: the local model, or a hosted API;
- for the local model: the server (Ollama, or an OpenAI-compatible server such as vLLM, llama.cpp, LM Studio or SGLang), its address, the model, the context window, thinking on or off, and how long the model stays in GPU memory afterwards;
- for a hosted API: the provider (Anthropic, OpenAI, OpenRouter or Google Gemini) and the model, for example `claude-haiku-5-5`.

The page checks the choice as you type. For the local model: whether the server answers, whether the model is downloaded (with a **Download** button for Ollama and a progress bar), the model's longest context, and whether it is in GPU memory now. For a hosted API: whether the server has the provider's key, whether the provider accepts it and has the model, and the model's limits; this asks only for the model's details and sends no meeting. Saved settings apply to every summary started afterwards, including those already queued; `.env` gives the defaults (`SUMMARY_PROVIDER`, `SUMMARY_API_*`, `LLM_*`), and **Use .env defaults** goes back to them.

### Hosted APIs

Each provider has a fixed address; only the model is chosen on the page, so a saved setting cannot send a transcript, or the key, anywhere else. The key comes from the server's `.env` and is never stored in the database or sent to a browser:

| Provider      | Key                                  | Address                           | Suggested model              |
| ------------- | ------------------------------------ | --------------------------------- | ---------------------------- |
| Anthropic     | `ANTHROPIC_API_KEY`                  | api.anthropic.com (official SDK)  | `claude-haiku-5-5`           |
| OpenAI        | `OPENAI_API_KEY`                     | api.openai.com                    | `gpt-5-mini`                 |
| OpenRouter    | `OPENROUTER_API_KEY`                 | openrouter.ai                     | `anthropic/claude-haiku-4.5` |
| Google Gemini | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | generativelanguage.googleapis.com (`GEMINI_BASE_URL` overrides) | `gemini-2.5-flash`           |

Claude is called through Anthropic's official SDK, which retries rate limits and overload itself; Anthropic reports each model's context window and longest answer, so a long meeting is read in parts only when it really exceeds them. The others use their OpenAI-compatible Chat Completions endpoints, with `SUMMARY_API_CONTEXT_TOKENS` (128K) as the window when the provider does not report one. A model that declines a request is reported as such. Up to `SUMMARY_API_CONCURRENCY` (2) summaries are written at once.

Choosing a hosted API sends the transcript, speaker names and meeting title to that provider, under its API terms; the privacy note on the upload page names the provider and its address. With OpenRouter, turn off prompt logging in your OpenRouter account settings.

### The default: Qwen3.8 27B, 3-bit

The default model is `batiai/qwen3.8-27b:q3`: Qwen3.8 27B quantised to 3 bits (Q3_K_M), about 13 GB on disk. It is a hybrid model: only 16 of its 64 layers use full attention and keep a KV cache that grows with the context (4 KV heads of 256 dimensions each); the other 48 are Gated DeltaNet layers with a fixed-size state. So the default 64K-token context window costs only about 2 GB with the 8-bit KV cache `scripts/llm.sh serve` turns on (4 GB at 16 bits, 4.3 GB for 128K), and the model with its context, about 15 GB, fits a 24 GB GPU (an L4 or an RTX 4090) with room to spare, but leaves almost nothing free on a 16 GB T4. It is not in Ollama's own library, which offers Qwen3.8 27B only at 4 bits (`qwen3.8:27b`, about 18 GB); that one is a good choice when memory allows. Any other model can be entered by name, for example a smaller `qwen3:14b`.

Memory: the model is loaded only while a summary is being written and released right after (`LLM_KEEP_ALIVE_SEC=0`), the same policy as the transcription models. A transcription session needs `MIN_FREE_VRAM_GB` (8 GB) free, so while a summary runs on a GPU, transcription uses the other GPU or waits for the summary to finish. With two GPUs you can also keep them apart: `LLM_GPUS=1` for Ollama and `WORKER_GPUS=0` for transcription.

### Long meetings

A local model's context window is much smaller than a hosted model's, and servers cut an over-long prompt silently. So the prompt is measured first (erring on the high side: one token per Chinese character and per digit). A transcript that fits is summarised in one call. A longer one is read in consecutive parts: the model writes detailed notes on each part (topics, who said what, decisions, numbers, dates, commitments, each with its `[hh:mm:ss]`), and then writes the document from the notes, following your template. No line of the transcript is dropped; the summary records how many calls it took. A larger context window means fewer parts and more GPU memory.

### Traditional Chinese

The prompt asks for Taiwan Traditional Chinese in English and in Chinese, but models, Qwen among them, still slip into Simplified, sometimes for whole paragraphs. So the finished summary is checked: every clause that contains a character used only in Simplified Chinese (们, 软, 发…) is converted with OpenCC's Taiwan phrasing (`s2twp`, as for transcripts: 软件 → 軟體), and everything else is left exactly as written. Converting the whole text instead would damage what is already right (OpenCC turns 干擾 into 幹擾 and 發佈 into 釋出). Speaker names, code and links are never changed, so renaming a speaker still finds them. This applies to summaries in 繁體中文, and to "auto" summaries of transcripts kept in Taiwan Traditional.

### Thinking

Qwen3 and Qwen3.8 can think before they answer. It is off by default: summaries take several times longer, and the gain on meeting notes is small. Turn it on for difficult material. Models that cannot think ignore the setting.

### Running the model server

`scripts/install.sh` installs Ollama into `~/.local/ollama` (no root; `--no-llm` skips it). Then:

```bash
scripts/llm.sh serve            # Ollama on 127.0.0.1:11434 (keep it running, or use deploy/systemd/meetingminutes-llm.service)
scripts/llm.sh pull             # download LLM_MODEL once (or use Download in Admin → Summary model)
scripts/llm.sh check            # confirm the server, the model, and a one-sentence answer
```

**Ollama is reachable from this machine only.** It has no authentication, so `scripts/llm.sh` always binds it to `127.0.0.1` (the port from `LLM_BASE_URL`, default 11434) and refuses to start if `OLLAMA_HOST` names any other address, such as `0.0.0.0`. Browsers never talk to it either: only the web server does, so the web server's port stays the only one to open in the firewall. `scripts/llm.sh check` confirms the listening socket is loopback only, and warns if an Ollama started some other way is open to the network.

Ollama goes in `~/.local/ollama` and the models in `~/.ollama/models` unless `.env` says otherwise: `OLLAMA_PREFIX` and `OLLAMA_MODELS` move them, for example off a home directory with a disk quota (`scripts/llm.sh where` shows where they are).

`serve` turns on flash attention and an 8-bit KV cache (half the memory for long transcripts) and keeps one model loaded at a time. An Ollama you installed another way is used if it is on `PATH`. For vLLM or another OpenAI-compatible server, choose **OpenAI-compatible** and give its address (with or without `/v1`) and the model name it serves; an API key, if it needs one, goes in `LLM_API_KEY` and is never shown in the browser.
