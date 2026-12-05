#!/usr/bin/env python3
"""Optional voice→text. transcribe(env, path) -> (text, note).

No backend is required for the bridge to run; without one you get ("", reason). Backends are
tried in order:
  A) WHISPER_CMD  — a command template; {wav} is substituted. whisper.cpp -otxt or stdout.
  B) faster-whisper in WHISPER_PYTHON (model via WHISPER_MODEL, default "base").
  C) openai-whisper (python module) in WHISPER_PYTHON or current interpreter.
ffmpeg converts the Telegram opus to 16 kHz mono wav first (auto-detected; FFMPEG override).

Standalone:  python transcribe.py <audio-file>   (печатает JSON)
"""
import os, sys, subprocess, tempfile

import json


def _load_env():
    home = os.environ.get("TG_HOME") or os.path.join(os.path.expanduser("~"), ".claude", "tg")
    env = {}
    try:
        for line in open(os.path.join(home, "config.env"), encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    except OSError:
        pass
    return env


def _find_ffmpeg(env):
    cand = (env.get("FFMPEG") or "").strip()
    if cand and os.path.exists(cand):
        return cand
    return "ffmpeg"


def _to_wav(env, path):
    ff = _find_ffmpeg(env)
    wav = os.path.join(tempfile.gettempdir(), "tg_voice_%d.wav" % os.getpid())
    subprocess.check_call([ff, "-y", "-i", path, "-ar", "16000", "-ac", "1", wav],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return wav


def _via_cmd(env, wav):
    tmpl = (env.get("WHISPER_CMD") or "").strip()
    if not tmpl:
        return None
    cmd = tmpl.replace("{wav}", wav)
    out = subprocess.check_output(cmd, shell=True, stderr=subprocess.DEVNULL,
                                  universal_newlines=True)
    # whisper.cpp -otxt writes <wav>.txt; prefer it if present, else use stdout.
    txt = wav + ".txt"
    if os.path.exists(txt):
        return open(txt, encoding="utf-8", errors="replace").read().strip()
    return out.strip()


def _via_faster_whisper(env, wav):
    py = (env.get("WHISPER_PYTHON") or "").strip()
    model = (env.get("WHISPER_MODEL") or "base").strip()
    code = (
        "import sys;from faster_whisper import WhisperModel;"
        "m=WhisperModel(%r,device='auto',compute_type='int8');"
        "segs,_=m.transcribe(sys.argv[1]);"
        "print(' '.join(s.text for s in segs).strip())" % model
    )
    interp = py or sys.executable
    out = subprocess.check_output([interp, "-c", code, wav],
                                  stderr=subprocess.DEVNULL, universal_newlines=True)
    return out.strip()


def _via_openai_whisper(env, wav):
    py = (env.get("WHISPER_PYTHON") or "").strip() or sys.executable
    model = (env.get("WHISPER_MODEL") or "base").strip()
    code = (
        "import sys,whisper;m=whisper.load_model(%r);"
        "print(m.transcribe(sys.argv[1]).get('text','').strip())" % model
    )
    out = subprocess.check_output([py, "-c", code, wav],
                                  stderr=subprocess.DEVNULL, universal_newlines=True)
    return out.strip()


def transcribe(env, path):
    """Return (text, note). text is '' if no backend produced output."""
    wav = None
    try:
        wav = _to_wav(env, path)
    except Exception as e:
        return "", "ffmpeg conversion failed: %s" % e

    for name, fn in (("WHISPER_CMD", _via_cmd),
                     ("faster-whisper", _via_faster_whisper),
                     ("openai-whisper", _via_openai_whisper)):
        try:
            res = fn(env, wav)
        except Exception:
            res = None
        if res:
            _cleanup(wav)
            return res, "via %s" % name
    _cleanup(wav)
    return "", "no transcription backend available"


def _cleanup(wav):
    for p in (wav, wav + ".txt"):
        try:
            if p and os.path.exists(p):
                os.remove(p)
        except OSError:
            pass


if __name__ == "__main__":
    # Вызывается сервисом switchboard: печатает JSON {"text":..., "note":...}.
    if len(sys.argv) < 2:
        raise SystemExit("usage: transcribe.py <audio-file>")
    text, note = transcribe(_load_env(), sys.argv[1])
    sys.stdout.write(json.dumps({"text": text, "note": note}, ensure_ascii=False))
