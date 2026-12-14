#!/usr/bin/env python3
"""Local word-level transcription for Lynk Motion via whisper.cpp (pywhispercpp).

Usage: whisper_transcribe.py <audio.wav> <model name or path> [language]
Prints JSON: {"language": "...", "words": [{"text", "start", "end"}]}
Install: pip install pywhispercpp
"""
import json
import sys


def main():
    audio, model = sys.argv[1], sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
    from pywhispercpp.model import Model

    params = dict(print_progress=False, print_realtime=False)
    if language:
        params["language"] = language
    m = Model(model, **params)
    segs = m.transcribe(audio, token_timestamps=True, max_len=1, split_on_word=True)
    words = []
    for s in segs:
        text = s.text.strip()
        if not text:
            continue
        words.append({"text": text, "start": s.t0 / 100.0, "end": s.t1 / 100.0})
    json.dump({"language": language or "auto", "words": words}, sys.stdout)


if __name__ == "__main__":
    main()
