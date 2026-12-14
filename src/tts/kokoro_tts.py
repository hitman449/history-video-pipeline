"""Kokoro text-to-speech for a batch of scenes.

Kokoro is a free, open-weight voice model (Apache 2.0) that runs on an ordinary
CPU, so it needs no account or key. The model (about 330 MB) downloads from
Hugging Face on first use and is cached after that.

Usage: python kokoro_tts.py jobs.json
jobs.json: [{"text": "...", "file": "out.wav", "lang_code": "a", "voice": "af_heart", "speed": 1.0}]
"""
import json
import sys

import numpy as np
import soundfile as sf
from kokoro import KPipeline

SAMPLE_RATE = 24000


def main(jobs_file):
    with open(jobs_file, encoding="utf-8") as f:
        jobs = json.load(f)
    pipelines = {}
    for job in jobs:
        code = job["lang_code"]
        if code not in pipelines:
            pipelines[code] = KPipeline(lang_code=code, repo_id="hexgrad/Kokoro-82M")
        pieces = []
        for result in pipelines[code](job["text"], voice=job["voice"], speed=job.get("speed", 1.0), split_pattern=r"\n+"):
            audio = result.audio if hasattr(result, "audio") else result[2]
            if audio is None:
                continue
            audio = audio.numpy() if hasattr(audio, "numpy") else np.asarray(audio)
            pieces.append(audio)
            # A short breath between sentences.
            pieces.append(np.zeros(int(SAMPLE_RATE * 0.12), dtype=audio.dtype))
        if not pieces:
            raise SystemExit(f"Kokoro produced no audio for: {job['text'][:60]}")
        sf.write(job["file"], np.concatenate(pieces), SAMPLE_RATE)
        print(f"wrote {job['file']}", flush=True)


if __name__ == "__main__":
    main(sys.argv[1])
