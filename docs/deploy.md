# Deploying

Running the service on a server: systemd, HTTPS on a public address, a dedicated user, workers on other machines and on Modal, and every setting in `.env`. The first installation is in the [README](../README.md#installation).

## Running the web server with systemd

On a Linux server, let systemd run the web server: it starts at boot, comes back after a crash, and logs to the journal. Run once, as root:

```bash
sudo scripts/install-service.sh              # install, enable and start meetingminutes-web
sudo scripts/install-service.sh --dry-run    # only show what it would do
sudo scripts/install-service.sh --uninstall  # back to tmux
```

It installs `/etc/systemd/system/meetingminutes-web.service` from `deploy/systemd/system/meetingminutes-web.service.in`, running as the user who owns the project directory (root warns; see "Running as a normal user"), with systemd's sandboxing options that the server does not need to do without (no new privileges, private `/tmp`, read-only system directories, no kernel tunables). It stops the copy running in tmux (`mm-web`) and starts the service. For a user other than root it adds a sudoers rule that lets that user restart this one service and read its last log lines, and nothing else.

Afterwards nothing changes in how you update: `scripts/restart.sh web` (and acme.sh after renewing a certificate) restarts the service and waits until the site answers, showing the last log lines if it does not come up. Look at it with `systemctl status meetingminutes-web` and `journalctl -u meetingminutes-web -f`. A crash restarts it after 3 seconds; five failed starts within 2 minutes (a broken `.env`, say) stop the retries until the next restart. The worker keeps running in tmux (`scripts/restart.sh worker`).

The units in `deploy/systemd/` (without `system/`) are the other way: user services for an ordinary login account (`systemctl --user`); they explain the `loginctl enable-linger` caveat. Use one way, not both.

## Exposing it on a public IP

People need HTTPS: it protects passwords on the way in, and browsers only allow recording on HTTPS pages. There are two ways to get it.

### Option A: serve HTTPS directly on a port (no reverse proxy)

The web server can serve HTTPS itself on any unprivileged port, so this needs no sudo.

1. Create a certificate for the server's address:

   ```bash
   scripts/make-cert.sh 203.0.113.10          # the public IP; add host names if you have them
   ```

   This creates `data/tls/ca.crt` (a private CA for your team, created once) and `data/tls/server.crt` / `server.key`, then prints the lines for `.env`.

2. Put them in `.env`:

   ```
   HOST=0.0.0.0
   PORT=8443
   TLS_CERT_FILE=data/tls/server.crt
   TLS_KEY_FILE=data/tls/server.key
   PUBLIC_URL=https://203.0.113.10:8443
   ```

3. Restart `scripts/start.sh` and `scripts/worker.sh`. People open `https://203.0.113.10:8443`. Plain `http://` on that port does not work.

**On the standard port 443 instead.** With a domain name, people can open `https://minutes.example.com` without a port number:

```
PORT=443
PUBLIC_URL=https://minutes.example.com
REDIRECT_PORTS=8443          # the earlier port: links to it keep working
HTTP_REDIRECT_PORT=80        # optional: http://minutes.example.com goes to https
```

Each port in `REDIRECT_PORTS` serves HTTPS with the same certificate, so bookmarks and shared links to `:8443` keep working, in one of two ways (`REDIRECT_PORT_MODE`):

- **`handoff`** (the default, for the move): a page opened at the old port gets a tiny page (under 2 KB, its script inline) that moves to the same path on `PUBLIC_URL` at once, without loading the site there; measured with a 150 ms round trip, it leaves within about 0.1 s of a plain redirect. Before moving, it looks for recordings this browser still holds at the old address: a browser keeps recordings that were not uploaded (an interrupted upload, a closed tab) per address, and the new address cannot read them. If there are any, the old port serves the site instead, whose banner says so, with a button to upload them (they go to the person's account like any upload), and the page moves by itself once none are left. Nobody has to be told to check first.
- **`redirect`**: every page gets a permanent redirect (308, cached for a day) to the same path on `PUBLIC_URL`. Switch to it once the move is long done.

In both, the worker API (`/internal/`) is answered there, so workers on other machines enrolled with the old address keep working; move them to the new one when convenient (`scripts/worker.sh enroll` again, or edit `serverUrl` in their `data/worker-credential.json`). `HTTP_REDIRECT_PORT` redirects everything, the worker API included, since nothing should travel unencrypted. Requests for another host name (the bare IP address) get 421 on these ports too.

Ports below 1024 need a privilege an ordinary user lacks. Rather than running the site as root, allow unprivileged users to open them, once, as root:

```bash
echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/60-meetingminutes-ports.conf && sudo sysctl --system
```

(`=443` if you do not use port 80.) If a port cannot be opened, the server says so and prints this command. Open the new ports in the firewall (`sudo ufw allow 443/tcp`, and `80/tcp`), and keep the old one open while it redirects. Sign-in carries over (cookies belong to the host name, not the port), and so do the language and the colour theme, which are kept with the account.

GPU workers on the same machine connect to a separate plain-HTTP port, `INTERNAL_PORT` (default 8788). It listens on 127.0.0.1 only, serves nothing but the token-protected worker API, and workers pick it up automatically when `TLS_CERT_FILE` is set. A worker on another machine needs `MM_SERVER_URL` pointed at a reachable address, for example through an SSH tunnel.

**Certificate warning.** Browsers do not know your team CA, so they show a warning. There are two ways to handle it:

- **Trust the CA on each computer (recommended).** Import `data/tls/ca.crt` once:
  - Windows: double-click it, then _Install Certificate → Current User → Place all certificates in: Trusted Root Certification Authorities_. This needs no admin rights and covers Chrome and Edge.
  - macOS: open it in Keychain Access, then set _Trust → Always Trust_.
  - Chrome on Linux: _Settings → Privacy and security → Security → Manage certificates → Authorities → Import_.
  - Firefox (all systems): _Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import_.

  Afterwards there is no warning, and re-issuing the server certificate (for example after an IP change) needs nothing new on clients.

- **Accept the warning.** Each person clicks through the warning once, after checking that the SHA-256 fingerprint shown by the browser matches the one `make-cert.sh` printed. Recording works either way.

**Publicly trusted certificate instead.** If the server has a domain name, a public certificate avoids the warning altogether. [acme.sh](https://github.com/acmesh-official/acme.sh) can issue one without root, using a DNS challenge (`--dns`), so no port 80 is needed. Issue it, then install it with `scripts/install-cert.sh`. That puts it in `data/tls/` and has every renewal restart the web server:

```bash
~/.acme.sh/acme.sh --issue --dns dns_cf -d minutes.example.com   # Cloudflare; other DNS providers have their own dns_* name
scripts/install-cert.sh minutes.example.com
```

Then set `PUBLIC_URL=https://minutes.example.com:8443` (the `TLS_*` lines stay as above). acme.sh renews the certificate from its daily cron job and runs `scripts/restart.sh web` afterwards. `scripts/restart.sh` restarts the server in tmux sessions (`mm-web`, `mm-worker`); `web` or `worker` restarts one of them. Let's Encrypt also issues certificates for bare IP addresses, but they last only about six days and must be validated on port 80 or 443, which normally needs privileges.

If the machine runs a firewall, the chosen port (8443 above) has to be open.

### Option B: behind a reverse proxy

Keep `HOST=127.0.0.1` and put a TLS-terminating proxy in front: `deploy/Caddyfile` (automatic HTTPS) or `deploy/nginx.conf`. Then set:

```
PUBLIC_URL=https://minutes.example.com
TRUST_PROXY=true
```

The proxy must accept request bodies larger than `UPLOAD_CHUNK_MB` (32 MB by default).

With either option, HTTPS turns on `Secure`, `__Host-` session cookies and HSTS. The server prints a warning at startup if it would serve plain HTTP on a network address.

### Answering only to the domain name

When the site has a domain name (say `PUBLIC_URL=https://minutes.example.com:8443`), the server answers only requests addressed to that name. A browser or scanner that opens `https://203.0.113.10:8443` gets `421 Misdirected Request` and nothing else: no sign-in page, no cookies, no API. Programs on the server itself (GPU workers, health checks, the dev server) may still use `localhost` / `127.0.0.1`. The names come from `PUBLIC_URL`. To allow more, list them all in `ALLOWED_HOSTS` (comma-separated, e.g. `ALLOWED_HOSTS=minutes.example.com,minutes.lab.local`). A worker on another machine must then use one of those names in `MM_SERVER_URL`.

Two more steps keep the IP address from revealing the site:

- **Use a certificate for the name only.** With Option A, issue the certificate for the domain, not the IP (`scripts/make-cert.sh minutes.example.com`, or better a public certificate as described above). Then anyone opening the IP also gets a certificate warning.
- **Know what this does not do.** The check keeps out casual and automated visitors, but it is not access control. The domain name is in the certificate the server presents, and in public certificate-transparency logs. Anyone who knows the name can send it while connecting to the IP. The sign-in is what protects the data. To limit who can connect at all, allow only your networks in the machine's firewall, or put the site behind a VPN.

## Running as a normal user

Nothing here needs root: the site listens on a port above 1024 (8443 in the examples, and 8788 on loopback for the workers on the same machine), so no capabilities, `setcap` or `authbind` are involved. For the standard port 443 (and 80), lower `net.ipv4.ip_unprivileged_port_start` once (see "On the standard port 443" above) instead of running as root. Run it as a user of its own. The web server parses requests from the internet and the worker decodes uploaded files with ffmpeg; as root, a flaw in either is a flaw in the whole machine, while a dedicated user reaches only this project and its data. `scripts/start.sh`, `scripts/worker.sh` and `scripts/restart.sh` print a warning when they are run as root (and still run).

On a server that was set up as root, `scripts/setup-user.sh` makes the change. Run it once, as root:

```bash
sudo scripts/setup-user.sh              # creates the system user "minutes"
sudo scripts/setup-user.sh meetings     # or another name (also MM_USER=meetings)
sudo scripts/setup-user.sh --dry-run    # only show what would be done
```

It creates the user if it does not exist (with a home directory and no password), gives it the project directory and the data directory, keeps the data directory at mode `700` and `.env` at `600`, and prints the steps below with your paths filled in. It deletes nothing and stops nothing, and it is safe to run again, for instance after an update done as root left files owned by root. A project under `/root` cannot be reached by another user: the script says so and changes nothing, and you move the project first (for example to `/opt/MeetingMinutes`).

Afterwards, as root:

1. Stop the services that still run as root: `tmux kill-session -t mm-web; tmux kill-session -t mm-worker`.
2. Run `sudo -u minutes -H scripts/install.sh` once more, with the options you used before (`--no-gpu` for a server without a GPU). Bun and uv are installed in the home directory of whoever ran it, and the worker's Python environment points there. Things kept in root's home directory do not move: Ollama and its models, and Hugging Face downloads. Recordings, the database, the worker's CPU models and its enrollment are in the data directory and stay as they are.
3. Start the services as that user: `sudo -u minutes -H scripts/restart.sh`. Look at them with `sudo -u minutes -H tmux attach -t mm-web` (or `mm-worker`).
4. Start them at boot: `sudo scripts/install-service.sh` runs the web server as a systemd service as `minutes` (see "Running the web server with systemd"); for the worker, `crontab -u minutes -e` with the line `@reboot /opt/MeetingMinutes/scripts/restart.sh worker`. Without systemd, the same cron line without `worker` starts both.
5. Update as that user from now on: `sudo -u minutes -H git -C /opt/MeetingMinutes pull`, then `sudo -u minutes -H scripts/restart.sh`.

**Certificate renewal.** `scripts/install-cert.sh` gives acme.sh a reload command (`scripts/restart.sh web`), and acme.sh renews from the crontab of the account it was installed for. If that was root, renewals would write `data/tls` as root, in files the new user cannot read, and restart the web server as root. Move it: as the new user, install acme.sh, issue the certificate again and run `scripts/install-cert.sh <domain>`; then, as root, `~/.acme.sh/acme.sh --remove -d <domain>`. Whichever account runs acme.sh must be able to write `data/tls`.

## Workers on other machines (NVIDIA, Mac)

GPUs elsewhere (a workstation with an NVIDIA card, a Mac with Apple silicon) can transcribe for the server **without being reachable from anywhere**: a worker only ever connects out to the site over HTTPS, asks for work, downloads that one recording, and sends back the transcript. Nothing connects to it, so it can sit behind NAT or a firewall with no open port.

To add one:

1. **Admin → System → Workers on other machines → Add**, and give it a name. The page shows a one-time enrollment code (valid for an hour) as a command.
2. On that machine, in a clone of this repository:
   ```
   scripts/install.sh --worker-only       # the worker only: no web server, no Ollama
   scripts/worker.sh enroll https://minutes.example.com:8443 mme_...
   scripts/worker.sh check                # downloads the models, shows what this machine can run
   scripts/restart.sh worker              # needs tmux (on a Mac: brew install tmux)
   ```
3. It appears in the list as **Connected**. Speaker separation on its GPU needs `HF_TOKEN` in its `.env`, as on the server.

How it works, and what it protects:

- **Its own credential.** Enrolling trades the code (single use) for a token that only this machine holds, in `data/worker-credential.json`, readable by its user only. The server keeps only a hash of it. **Revoke** stops it at once and puts any recording it was working on back in the queue. The shared `WORKER_TOKEN` stays for workers on the server itself.
- **Only its own jobs.** A remote worker can use only worker IDs under its own key, and can download only the recording of a job it is running at that moment. It gets URLs, never paths on the server. Compacting originals, which rewrites files on the server's disk, is left to the server's own worker.
- **Only the sound travels.** The worker downloads a small audio-only copy (mono Opus, 48 kbit/s: about 21 MB per hour), not the file as uploaded, which may be a video or an uncompressed WAV many times larger. The server makes it when the job is claimed (for a worker started on demand, before it is woken: see below), with the ffmpeg in the worker's Python environment on the server (or `FFMPEG_BIN`, or one on the PATH), one at a time and at low priority, and removes it once the job is done. Audio that is already compressed (192 kbit/s or less, with no video, read from the file's header in under a second) is sent as it is: a copy would save only a few megabytes an hour, and on a small server takes minutes to make. Whether the original has video is found on the server, so the video pane still works. Recordings under 8 MB, already compacted ones, or a server without ffmpeg also send the original. The meeting page shows the download as the first tenth of the progress bar ("Sending the recording").
- **In transit and afterwards.** Everything goes over the site's HTTPS, with the certificate verified (`MM_CA_FILE` for a self-signed one). Downloads resume after a dropped connection; the playback copy and waveform go back in chunks and are put in place only when the job completes. The worker works in a private temporary folder that is deleted after each job, so no recording stays on that machine.
- **People are told.** While any machine is enrolled, the upload page says recordings may be processed on other computers the administrator connected.

Platforms:

| Machine                   | Speech recognition           | Speaker separation              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ---------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux + NVIDIA            | Qwen3-ASR on CUDA            | pyannote on CUDA                | The same as the server's own worker; GPU memory is checked with `nvidia-smi`.                                                                                                                                                                                                                                                                                                                                              |
| Mac (Apple silicon)       | Qwen3-ASR on the GPU (`mps`) | pyannote on `mps`               | Chosen automatically on an arm64 Mac (`MM_DEVICE=mps`). Operations the Apple GPU lacks fall back to the CPU (`PYTORCH_ENABLE_MPS_FALLBACK=1`). The model runs in bfloat16; if it fails on yours, try `ASR_DTYPE=float16` or `float32`. Unified memory is shared with the system, so no free-memory check is made. **Not yet tested on real hardware**: run `scripts/worker.sh check`, then transcribe one short recording. |
| Any, without GPU packages | Transcription API            | CPU (sherpa-onnx) or pyannoteAI | `scripts/install.sh --worker-only --no-gpu`.                                                                                                                                                                                                                                                                                                                                                                               |

Each worker reports what it can run and which API keys it has, and the server hands it only work it can do: a worker without the key a setting needs is never handed that job (it would only fail).

**Settings per machine.** Admin → Transcription is the site-wide default. In Admin → System → Workers on other machines, each machine (and "Workers on this server") has its own **Settings**: speech recognition (its GPU or the transcription API) and speaker separation (its GPU, its CPU or pyannoteAI), each either its own or the site-wide one. A typical setup: the Mac and the NVIDIA box on their own GPUs, the server through the API with CPU separation.

**Fallback machines.** A machine marked as a fallback takes a recording only after it has waited a while (2 minutes by default) **while a machine ahead of it is connected, or can be woken on demand** (a Modal worker whose last wake-up call did not fail); otherwise it takes work at once. Ahead means not a fallback, or a fallback that waits less, so several fallbacks take turns by their wait: for example Modal first, then a Mac after 1 minute, then the server after 10. With the server as a fallback, the GPU machines do the work while they are on, and the server picks it up when they are off. The upload page describes every path a recording may take ("depending on which worker takes it…") when machines are set differently.

### A cloud GPU started on demand (Modal)

A worker can also run on [Modal](https://modal.com), a serverless GPU platform that bills by the second and costs nothing while idle (its Starter plan includes a monthly compute credit). It is not kept running: when a recording it can take is queued, the server calls its **wake-up address**, Modal starts the worker on a GPU, and the worker processes the queue like any other remote worker, then exits once there has been no work for a minute. `deploy/modal/app.py` is the whole setup.

#### What you need

- The site online at a public `https://` address, with `PUBLIC_URL` set: the worker on Modal connects to it from outside, like any remote worker.
- A [Modal](https://modal.com) account. Set a spending limit in its settings.
- A computer with this repository checked out and Python, to run the Modal commands below. It is needed only while setting up and updating, not while the worker runs.
- For speakers separated by pyannote on the Modal GPU: a Hugging Face account that has accepted the conditions of [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1), and a read token.

#### Setting it up

Run these in this repository's folder, in this order.

1. **Install the Modal CLI and sign in** (once per computer):
   ```bash
   pip install modal
   ```
   ```bash
   modal setup
   ```
2. **Create the Modal secret with the worker's keys, before anything else.** Every Modal command loads the whole app, whose GPU functions use this secret, so enrolling fails until it exists; and `HF_TOKEN` is what downloads the pyannote model. Put in only the keys your settings use: `HF_TOKEN` for pyannote on the GPU, `OPENROUTER_API_KEY` for speech recognition through OpenRouter, `PYANNOTEAI_API_KEY` for pyannoteAI.
   ```bash
   modal secret create meetingminutes-worker HF_TOKEN=hf_... OPENROUTER_API_KEY=sk-or-...
   ```
   To change a key later, run it again with `--force`.
3. **Make a one-time code on the site:** **Admin → System → Workers on other machines → Add**, name it (for example "Modal T4") and press **Create enrollment code**. The dialog's "Use a Modal cloud GPU instead" part shows the next commands with the code filled in. The code works once, for an hour.
4. **Enroll** with that code:
   ```bash
   modal run deploy/modal/app.py::enroll --server-url https://minutes.example.com --code mme_...
   ```
   The worker's credential goes to the Modal volume `meetingminutes-worker-data`, never to this checkout; the wake-up endpoint gets only the key ID and the token's hash.
5. **Deploy.** It prints the wake-up address, ending in `-wake.modal.run`:
   ```bash
   modal deploy deploy/modal/app.py
   ```
   For another GPU than the T4: `MM_MODAL_GPU=L4 modal deploy deploy/modal/app.py` (see the settings below).
6. **Download the models now** (recommended: a few GB, once, kept in the volume), so the first recording does not wait for them. This also checks that the keys work and the models load on the GPU:
   ```bash
   modal run deploy/modal/app.py::prepare
   ```
7. **Enter the wake-up address** on the site: in that worker's **Settings** (Admin → System), paste it as the **wake-up address**, save, and press **Wake it now**. "Wake-up sent" means the whole path works: the server signed the call, Modal checked it and started the GPU. With nothing queued, the worker exits again within about 15 seconds. The same dialog sets what this machine runs (speech recognition and speaker separation), like any worker.
8. **Try a short recording.** The worker shows as **Standby** in the list, **Connected** while it works, then Standby again. Then look at the run in the Modal dashboard: how long it took and what it cost. Measure an hour-long meeting once before relying on an estimate for pricing.

#### How it behaves

- **When it is called.** The server checks every 15 seconds, and right after a recording is queued. It calls only while the worker is offline and a job it can take is waiting: for a worker marked as a fallback, only once the job has waited its turn. It calls at most once every 2 minutes (a cold start, model loading included, takes about one to two minutes), and gives up on a job after 3 calls that did not lead to it being taken. Once the worker has come up since a call, new work calls it again at once; and as it exits when idle it tells the server, so it counts as offline right away rather than for another minute. While it is starting, the list shows **Starting**: it takes the recording by itself once up, so there is no need to wake it by hand. The settings dialog shows how the last call went.
- **Only the server can start it.** Each call is signed with an HMAC of the time and the worker's ID, keyed by the hash of the worker's token, which the server stores and the worker can compute. The wake-up endpoint (a small CPU function) answers anyone else with 401 and starts no GPU. It also refuses a call more than a minute old and any call no newer than the last one it accepted, so a call seen on the way cannot be sent again; and while a worker run is starting or working it starts no second one. It holds only the key ID and the token's hash (in a Modal Dict), no secrets and not the volume with the credential. One container runs at a time.
- **What it runs** follows the machine's settings, like any worker. A typical choice is speakers separated by pyannote on the Modal GPU, with speech recognised by Qwen3-ASR on that GPU or through the API. On a T4, which has no bfloat16, the ASR model loads in float16 by itself.
- **Costs.** GPU time is billed per second, from the container's start (cold start and model loading included) until the worker exits a minute after the queue empties. So that the GPU does not wait for the server: a recording that needs an audio-only copy has it made first, the worker is woken when the copy is ready, and a worker already running is not handed a recording whose copy is still being made.
- **With other workers.** If a machine of your own (a Mac, a GPU box) also works for the site, mark the Modal worker as a **fallback**: your machine takes recordings while it is on, and Modal is called only when a recording has waited.

#### Settings

Environment variables of `modal deploy` (and of `modal run`, which must match):

| Variable               | Default                 | What it does                                                      |
| ---------------------- | ----------------------- | ----------------------------------------------------------------- |
| `MM_MODAL_GPU`         | `T4`                    | GPU type: `T4` (16 GB), `L4` (24 GB), `A10G`, …                   |
| `MM_MODAL_IDLE_SEC`    | `60`                    | Seconds without work, after a recording, before the worker exits. |
| `MM_MODAL_SECRET`      | `meetingminutes-worker` | Name of the Modal secret with the keys.                           |
| `MM_MODAL_TIMEOUT_SEC` | `21600` (6 hours)       | Longest one run may take (a long recording and what follows it).  |

#### Updating

The container runs the worker code from the checkout you deployed: after `git pull`, run `modal deploy deploy/modal/app.py` again. Enrolled with a version of `app.py` from before the wake-up endpoint kept its own key? Run `modal run deploy/modal/app.py::sync_wake_key` once after deploying.

#### When something is wrong

- **Enrolling or deploying says the secret is not found:** create it first (step 2), with the name in `MM_MODAL_SECRET`.
- **Wake it now answers 503:** the endpoint has no key yet; enroll (step 4), or run `sync_wake_key`.
- **401:** the call was refused: a server clock far off (more than a minute), or the worker was enrolled again on the site without enrolling Modal again.
- **Woken, but recordings are not taken:** the worker's settings ask for something it cannot do, such as pyannote without `HF_TOKEN`, or the API without its key. Its row in Admin → System and the Modal logs say which.
- **Speakers are not separated:** `HF_TOKEN` is missing, or the model's conditions were not accepted on Hugging Face with that account; `prepare` shows the error.

The worker side is ordinary: `python -m mm_worker run --exit-when-idle 60` (or `MM_EXIT_WHEN_IDLE_SEC`) makes any worker exit after a minute without work, and a remote worker's token may also be given as `WORKER_TOKEN` (with `MM_SERVER_URL`) instead of an enrollment file.

## Configuration

All settings are environment variables. Put them in `.env` at the repository root; `.env.example` documents each one. The most relevant:

| Variable                                                                         | Default                                                       | Purpose                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUBLIC_URL`                                                                     | –                                                             | External URL. Controls secure cookies and invite links.                                                                                                                                                                                                                                                                              |
| `ADMIN_CONTACT`                                                                  | –                                                             | Contact shown on the sign-in page for people without an account or who forgot their password (an email becomes a mailto link).                                                                                                                                                                                                       |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM`              | – / `587` / – / – / –                                         | Outgoing email (or `SMTP_URL` in place of the first four; `SMTP_FROM` for `MAIL_FROM`; `SMTP_SECURE=true` for TLS from the start, the default on port 465): address confirmation, password resets, receipts (see [Sign-up and selling plans](features.md#sign-up-and-selling-plans-ecpay)). `MAIL_TRANSPORT=log` only logs messages. |
| `ECPAY_MODE` / `ECPAY_MERCHANT_ID` / `ECPAY_HASH_KEY` / `ECPAY_HASH_IV`          | `stage` / ECPay's test shop                                   | ECPay for selling plans: its test system, or `production` with your shop's values.                                                                                                                                                                                                                                                   |
| `SELLER_NAME` / `SELLER_EMAIL` / `SELLER_PHONE`                                  | –                                                             | Who sells the plans, shown at the foot of the public and purchase pages. Use the email or phone verified with ECPay.                                                                                                                                                                                                                 |
| `GOOGLE_CLIENT_ID`                                                               | –                                                             | Google OAuth client ID that lets people create Google Docs from summaries (see [Exporting to Google Docs](features.md#exporting-to-google-docs)).                                                                                                                                                                                    |
| `TRUST_PROXY`                                                                    | `false`                                                       | Trust `X-Forwarded-*` headers from your proxy.                                                                                                                                                                                                                                                                                       |
| `TRUSTED_PROXIES`                                                                | empty                                                         | With `TRUST_PROXY`, the address of a proxy on another machine with a public address. The forwarded address is believed only from this machine, a private network or these, and only the entry the proxy added (the last).                                                                                                            |
| `ALLOWED_HOSTS`                                                                  | host of `PUBLIC_URL`                                          | Host names the site answers to; requests for any other host (such as the bare IP) get 421. Empty with no `PUBLIC_URL`: any host.                                                                                                                                                                                                     |
| `DATA_DIR`                                                                       | `data`                                                        | SQLite database, media, and tokens. Back this directory up.                                                                                                                                                                                                                                                                          |
| `TLS_CERT_FILE` / `TLS_KEY_FILE`                                                 | empty                                                         | Serve HTTPS directly (see "Option A").                                                                                                                                                                                                                                                                                               |
| `INTERNAL_PORT`                                                                  | `8788`                                                        | Loopback-only worker API port, used when `TLS_CERT_FILE` is set.                                                                                                                                                                                                                                                                     |
| `MAX_UPLOAD_MB` / `UPLOAD_CHUNK_MB`                                              | `4096` / `32`                                                 | Largest accepted file, and the size of each upload request. The upload page shows `MAX_UPLOAD_MB` and rejects larger files before sending. A reverse proxy must allow request bodies larger than `UPLOAD_CHUNK_MB` (for example nginx `client_max_body_size 64m`); otherwise users see "the server refused the upload (HTTP 413)".   |
| `MAX_AUDIO_HOURS`                                                                | `8`                                                           | Longest recording a worker decodes. Longer (or crafted) files fail with a clear message instead of exhausting memory. The decoded audio is held in memory, about 230 MB per hour of recording, so on a server with little memory set this to what fits.                                                                              |
| `HF_TOKEN`                                                                       | –                                                             | Enables speaker diarization (and with it, recognising speakers by voice).                                                                                                                                                                                                                                                            |
| `VOICE_MATCH_THRESHOLD` / `VOICE_SUGGEST_THRESHOLD`                              | `0.6` / `0.45`                                                | Voice similarity at which a speaker is named after a known voice, or only suggested.                                                                                                                                                                                                                                                 |
| `ASR_MODEL` / `ASR_BACKEND`                                                      | `Qwen/Qwen3-ASR-1.7B` / `transformers`                        | Recognition model and engine (`vllm` for speed).                                                                                                                                                                                                                                                                                     |
| `WORKER_GPUS`                                                                    | all                                                           | GPUs to run workers on, as `nvidia-smi` numbers them, e.g. `0,1`.                                                                                                                                                                                                                                                                    |
| `WORKER_NICE`                                                                    | `10`                                                          | CPU priority of the worker: `scripts/worker.sh` runs it under `nice -n 10`, so the web server on the same machine stays responsive while a recording is decoded or its speakers are separated on the CPU. `19` is the lowest priority; `0` runs it without `nice`.                                                                   |
| `MIN_FREE_VRAM_GB`                                                               | `8`                                                           | Free GPU memory a GPU needs before a GPU session starts on it. Raise it if sessions run out of memory with a larger `ASR_BATCH_SIZE`.                                                                                                                                                                                                |
| `MEDIA_COMPACT` / `MEDIA_COMPACT_AFTER_DAYS` / `MEDIA_COMPACT_KBPS`              | `false` / `7` / `32`                                          | Replace originals with mono Opus audio this many days after transcription, dropping any video (see Operations, "Disk space"). The first two are defaults: Admin → System overrides them.                                                                                                                                             |
| `MEDIA_RETENTION_DAYS`                                                           | `0`                                                           | Delete recordings (original, playback copy, waveform) this many days after transcription: `0` keeps them, or `7` / `30`. Transcripts, speakers and summaries stay. The site's maximum: each person may choose a shorter period in Settings. A default: Admin → System overrides it.                                                  |
| `MEDIA_KEEP_VIDEO`                                                               | `false`                                                       | Keep a video's picture. By default a video is replaced by its audio-only Opus copy as soon as it is transcribed (whatever the compacting policy says), so the site stores and offers only sound.                                                                                                                                     |
| `ASR_ENGINE` / `ASR_API_PROVIDER` / `ASR_API_MODEL`                              | `local` / `openrouter` / `qwen/qwen3-asr-1.7b`                | Where speech is recognised: `local` (the GPU) or `api`, and with `api` the service (`openrouter` or `openai`) and model. Defaults: Admin → Transcription overrides them. `ASR_API_BASE_URL` is the address of an OpenAI-compatible server (empty: OpenAI).                                                                           |
| `DIARIZATION_ENGINE` / `PYANNOTEAI_API_KEY`                                      | `local` / –                                                   | Who separates speakers: `local` (pyannote on the GPU), `cpu` (sherpa-onnx) or `pyannoteai`. This is a default that Admin → Transcription overrides. The key is read by workers only. `DIARIZATION_CPU_THREADS` / `DIARIZATION_CPU_THRESHOLD` tune the CPU option.                                                                    |
| `OPENROUTER_API_KEY` / `ASR_API_KEY`                                             | –                                                             | Worker only: the key for OpenRouter, or for an OpenAI-compatible server (`ASR_API_KEY` also serves OpenRouter; `OPENAI_API_KEY` serves api.openai.com only, never another OpenAI-compatible address). Never sent to the web server or browsers.                                                                                      |
| `MIN_FREE_VRAM_API_GB` / `ASR_API_CONCURRENCY`                                   | `3` / `4`                                                     | With an API: free GPU memory a session needs (pyannote only), and segments sent at the same time. `ASR_API_TIMEOUT_SEC` (120) limits one request.                                                                                                                                                                                    |
| `MODEL_KEEPALIVE_SEC`                                                            | `0`                                                           | Seconds a GPU session waits for more work before releasing the GPU.                                                                                                                                                                                                                                                                  |
| `SUMMARY_PROVIDER`                                                               | `local`                                                       | Who writes summaries: `local` or `api`. A default: Admin → Summary model overrides it.                                                                                                                                                                                                                                               |
| `SUMMARY_API_PROVIDER` / `SUMMARY_API_MODEL`                                     | `anthropic` / the provider's suggestion                       | With `api`: `anthropic`, `openai`, `openrouter` or `gemini`, and the model (e.g. `claude-haiku-5-5`). Defaults: the admin page overrides them.                                                                                                                                                                                       |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY` / `GEMINI_API_KEY` | –                                                             | The hosted provider's key; only the one in use is needed. Never stored in the database or sent to browsers.                                                                                                                                                                                                                          |
| `GEMINI_BASE_URL`                                                                | –                                                             | Optional reverse-proxy address for Google Gemini (e.g. a Cloudflare Worker forwarding to `generativelanguage.googleapis.com` when the server's IP is GeoIP-blocked).                                                                                                                                                                  |
| `SUMMARY_API_CONTEXT_TOKENS` / `SUMMARY_API_CONCURRENCY`                         | `128000` / `2`                                                | Context window when the provider does not report one, and summaries written at once with a hosted API. Each person can have at most 3 summaries queued or running.                                                                                                                                                                   |
| `LLM_API` / `LLM_BASE_URL` / `LLM_MODEL`                                         | `ollama` / `http://127.0.0.1:11434` / `batiai/qwen3.8-27b:q3` | The local model server and model (`openai` for vLLM, llama.cpp, LM Studio).                                                                                                                                                                                                                                                          |
| `LLM_VISION`                                                                     | `false`                                                       | The local model reads pictures (Qwen-VL, Gemma 3, LLaVA…): summaries are then shown the meeting's slides. Hosted models always are.                                                                                                                                                                                                  |
| `LLM_CONTEXT_TOKENS` / `LLM_THINK`                                               | `65536` / `false`                                             | Context window (longer transcripts are read in parts) and thinking.                                                                                                                                                                                                                                                                  |
| `LLM_KEEP_ALIVE_SEC` / `LLM_GPUS`                                                | `0` / all                                                     | Seconds the model stays in GPU memory after a summary; GPUs Ollama may use (`scripts/llm.sh`).                                                                                                                                                                                                                                       |
| `LLM_TIMEOUT_SEC` / `LLM_CONCURRENCY` / `LLM_API_KEY`                            | `3600` / `1` / –                                              | Longest summary, summaries at once, and a key for an OpenAI-compatible server (never sent to browsers).                                                                                                                                                                                                                              |
