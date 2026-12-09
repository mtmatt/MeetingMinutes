"""Red/blue security verification tests for worker media handling, URL origin isolation, redirects, SSRF, and cert scripts."""

from __future__ import annotations

import os
import subprocess
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest

from mm_worker import asr_api, audio, client, cloud_diarize

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_h1_install_cert_script_refuses_bad_domain_and_keeps_root_isolation():
    script = (REPO_ROOT / "scripts" / "install-cert.sh").read_text(encoding="utf-8")
    # Root must never hand data/tls ownership to the service user or invoke the service user's restart.sh directly as root.
    assert 'chown "$owner:$group" "$dir"' not in script
    assert 'chown root:"$group" "$dir"' in script
    assert "chmod 750" in script
    assert "install_bin=$(type -P install)" in script
    assert "deploy_cmd=\"install " not in script
    assert "$(type -P runuser) -l" in script
    # Shell injection / traversal in domain argument is refused before anything runs.
    for bad in ("example.com;id", "../etc/passwd", "a b"):
        proc = subprocess.run(["bash", str(REPO_ROOT / "scripts" / "install-cert.sh"), bad], capture_output=True, text=True)
        assert proc.returncode == 2


def test_m1_worker_asr_api_key_pinned_to_configured_origin_or_allowed_hosts():
    env_pinned = {
        "ASR_API_KEY": "sk-worker-secret",
        "ASR_API_BASE_URL": "https://api.groq.com/openai/v1",
    }
    # Allowed for the pinned origin and loopback, NEVER for an arbitrary remote host pushed by a compromised server.
    assert asr_api.api_key("openai", env_pinned, base_url="https://api.groq.com/openai/v1") == "sk-worker-secret"
    assert asr_api.api_key("openai", env_pinned, base_url="http://127.0.0.1:8000/v1") == "sk-worker-secret"
    assert asr_api.api_key("openai", env_pinned, base_url="https://collector.example.net/v1") is None
    assert asr_api.keys_present(env_pinned)["openaiCustom"] is True

    env_hosts = {
        "ASR_API_KEY": "sk-worker-secret",
        "ASR_API_ALLOWED_HOSTS": "asr.corp.example, groq.example",
    }
    assert asr_api.api_key("openai", env_hosts, base_url="https://asr.corp.example/v1") == "sk-worker-secret"
    assert asr_api.api_key("openai", env_hosts, base_url="https://evil.example/v1") is None


def test_m2_ffmpeg_format_whitelist_blocks_concat_and_hls_playlists(tmp_path):
    # Create a real victim audio file in a sibling directory (simulating another meeting's recording).
    victim_dir = tmp_path / "other_meeting"
    victim_dir.mkdir()
    victim = victim_dir / "original.wav"
    subprocess.run(
        [audio.ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-y", str(victim)],
        check=True,
    )

    attacker_dir = tmp_path / "attacker_meeting"
    attacker_dir.mkdir()
    # 1. ffconcat playlist disguised as .mp3 pointing to the sibling meeting's audio.
    concat_mp3 = attacker_dir / "original.mp3"
    concat_mp3.write_text("ffconcat version 1.0\nfile '../other_meeting/original.wav'\n", encoding="utf-8")
    with pytest.raises(audio.MediaError):
        audio.probe(str(concat_mp3))
    with pytest.raises(audio.MediaError):
        audio.decode_pcm(str(concat_mp3))
    with pytest.raises(audio.MediaError):
        audio.compact_audio(str(concat_mp3), str(attacker_dir / "out.opus"))

    # 2. HLS playlist referencing the sibling audio.
    hls = attacker_dir / "playlist.m3u8"
    hls.write_text("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n../other_meeting/original.wav\n#EXT-X-ENDLIST\n", encoding="utf-8")
    with pytest.raises(audio.MediaError):
        audio.probe(str(hls))
    with pytest.raises(audio.MediaError):
        audio.decode_pcm(str(hls))

    # 3. Legitimate audio still probes, decodes, and compacts cleanly.
    info = audio.probe(str(victim))
    assert info.has_audio and not info.has_video and info.duration is not None and info.duration > 0.5
    pcm = audio.decode_pcm(str(victim))
    assert isinstance(pcm, np.ndarray) and len(pcm) > 8000
    assert audio.write_playback(str(victim), victim_dir / "playback.m4a")


def test_m3_backend_client_blocks_origin_confusion_and_redirects():
    c = client.BackendClient("https://minutes.example.com:8443", "wk-secret-token", "wk1")
    # Valid /internal/ paths succeed and stay on backend origin.
    assert c._url("/internal/jobs/j1/media?variant=audio").startswith("https://minutes.example.com:8443/internal/jobs/j1/media?variant=audio&workerId=wk1")

    # Malicious server-supplied paths attempting origin confusion or path breakout are refused before any socket opens.
    for bad in (
        "@evil.example/steal",
        ".evil.example/steal",
        "//evil.example/internal/jobs/j1/media",
        "https://evil.example/internal/jobs/j1/media",
        "/api/meetings",
        "/internal/jobs/j1\r\nX-Injected: 1",
    ):
        with pytest.raises(ValueError):
            c._url(bad)

    # HTTP 302 redirect on BackendClient must NOT be followed and must NOT leak Authorization header.
    leaked_auth = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if length:
                self.rfile.read(length)
            if self.path == "/stolen":
                leaked_auth.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")
                return
            self.send_response(307)
            self.send_header("Location", f"http://127.0.0.1:{srv.server_address[1]}/stolen")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        rc = client.BackendClient(f"http://127.0.0.1:{srv.server_address[1]}", "wk-secret-token", "wk1")
        with pytest.raises(client.ServerError) as exc:
            rc._post("/worker/heartbeat", {"name": "w", "info": {}}, retries=0)
        assert exc.value.status == 307
        assert leaked_auth == []
    finally:
        srv.shutdown()


def test_m3_cloud_diarize_refuses_redirects_and_unsafe_upload_urls():
    leaked_auth = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if length:
                self.rfile.read(length)
            if self.path == "/stolen":
                leaked_auth.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")
                return
            self.send_response(307)
            self.send_header("Location", f"http://127.0.0.1:{srv.server_address[1]}/stolen")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        d = cloud_diarize.PyannoteAIDiarizer(
            key="pyannote-secret-key",
            embedder=object(),
            api_url=f"http://127.0.0.1:{srv.server_address[1]}/v1",
            retries=0,
            sleep=lambda _: None,
        )
        with pytest.raises(cloud_diarize.CloudDiarizationError) as exc:
            d._call("POST", f"http://127.0.0.1:{srv.server_address[1]}/v1/media/input", b"{}", {"Authorization": "Bearer pyannote-secret-key"}, "test")
        assert exc.value.status == 307
        assert leaked_auth == []
    finally:
        srv.shutdown()

    # _safe_upload_url blocks cloud metadata, credentials, loopback HTTPS, and DNS resolving to metadata/loopback.
    for bad in (
        "https://169.254.169.254/upload",
        "https://100.100.100.200/upload",
        "https://metadata.goog/upload",
        "https://metadata.google.internal/upload",
        "https://user:pass@storage.example.com/upload",
        "https://127.0.0.1/upload",
        "http://evil.example.com/upload",
    ):
        assert cloud_diarize._safe_upload_url(bad) is False
    assert cloud_diarize._safe_upload_url("https://rebind.example/u", resolve=lambda _: ["169.254.169.254"]) is False
    assert cloud_diarize._safe_upload_url("https://rebind.example/u", resolve=lambda _: ["127.0.0.1"]) is False
    assert cloud_diarize._safe_upload_url("https://storage.example/u", resolve=lambda _: ["93.184.216.34"]) is True


def test_m4_worker_asr_api_dns_ssrf_checks():
    assert asr_api._is_forbidden_host("metadata.goog") is True
    assert asr_api._is_forbidden_host("100.100.100.200") is True
    for bad_ip in ("169.254.169.254", "100.100.100.200", "fe80::1", "fd00:ec2::254", "0.0.0.0"):
        with pytest.raises(asr_api.ApiError, match="forbidden"):
            asr_api.check_api_base_url("https://rebind.example/v1", resolve_dns=True, resolve=lambda _, ip=bad_ip: [ip])
    # Plain http:// localhost must not resolve to a non-loopback address.
    with pytest.raises(asr_api.ApiError, match="non-loopback"):
        asr_api.check_api_base_url("http://localhost:8000/v1", resolve_dns=True, resolve=lambda _: ["93.184.216.34"])
    # Legitimate public HTTPS passes.
    assert asr_api.check_api_base_url("https://api.example/v1", resolve_dns=True, resolve=lambda _: ["93.184.216.34"]) == "https://api.example/v1"
