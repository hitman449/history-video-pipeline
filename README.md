# History video pipeline

Turns a history topic into a narrated, captioned 1080p YouTube video, in English and Hindi, with a thumbnail, title, description and chapters. Faceless, up to 10 minutes, built to stay within about ₹550 a month.

```
topic ─► script (LLM, JSON scenes) ─► you review ─► voice (Azure TTS or free Kokoro)
      ─► pictures (Wikimedia Commons, a new one every ~7 s) + animated cards over blurred pictures
      ─► frame-by-frame render (smooth pan/zoom, dissolves, text that fades in)
      ─► ffmpeg (burned-in captions, levelled sound, optional music)
      ─► thumbnail + metadata ─► you watch ─► upload as private (YouTube API)
```

## Quick start

Needs Node 20 or newer, ffmpeg, and the Noto fonts (Ubuntu: `sudo apt install ffmpeg fonts-noto-core`; on Windows or a Mac, install Noto Sans, Noto Serif and the Devanagari versions and set `FONT_DIR` to the folder they're in).

```
npm install
node src/cli.mjs demo        # offline test, no keys: robot voice, text cards only
VOICE_PROVIDER=kokoro VISUALS_PROVIDER=wikimedia node src/cli.mjs demo   # same, with a natural free voice and real pictures
```

The demo writes `videos/iron-pillar-of-delhi/en/` and `.../hi/`.

## Making a real video

1. Copy `.env.example` to `.env` and fill in the keys you have.
2. `node --env-file=.env src/cli.mjs script "The Iron Pillar of Delhi" --angle "focus on the metallurgy"`
3. Read `videos/<slug>/en/script.json` and `.../hi/script.json`. Edit anything, especially facts, then
   `node --env-file=.env src/cli.mjs approve <slug> en script` (and `hi`).
4. `node --env-file=.env src/cli.mjs build <slug>`
5. Watch `video.mp4`, check `thumbnail.jpg` and `description.txt`, then `approve <slug> <lang> video`.
6. Upload (only when you're ready): `node --env-file=.env src/cli.mjs upload <slug> en --publish-at 2027-01-05T18:30:00+05:30 --confirm`

## What each key is for

| Variable | Used for | Cost |
|---|---|---|
| `GEMINI_API_KEY` + `LLM_MODEL` | Script writing (or `LLM_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`) | Gemini free tier, or a few rupees per script |
| `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | Voice (en-IN-NeerjaNeural, hi-IN-SwaraNeural; change in `config/channel.json`) and word timings for the word-by-word captions | Free tier: 0.5M characters a month, about 50 ten-minute videos |
| `PEXELS_API_KEY` | Short stock video clips (rain, ruins, fire...) mixed in with the historical pictures, and moving backgrounds behind text | Free (200 searches an hour) |
| `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN` | Upload. Run `node --env-file=.env src/cli.mjs auth` once on your own computer to get the refresh token | Free (default quota allows 100 uploads a day) |

### Voices

- `auto`: Azure when `AZURE_SPEECH_KEY` is set, otherwise Kokoro.
- `azure` (default for real videos): Microsoft's Indian English and Hindi voices. Best Hindi quality; needs the free Azure key.
- `kokoro`: free open-weight voice that runs on your CPU, no key. Very natural in English, decent in Hindi. Install with `pip install torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu` then `pip install -r requirements-voice.txt`. Voices are set under `voice.kokoro` in `config/channel.json`.
- `espeak`: robotic, only for testing that the pipeline runs.

### Background music

Put tracks you're allowed to use (for example from the YouTube Audio Library) in `music/`. Each video picks one by its title, loops it under the narration, and dips it whenever the voice speaks (`music.volume` in `config/channel.json`, default 0.25). Keep the repository private if you add tracks.

### Captions

Captions are burned in and the word being spoken turns gold. Set `captions.highlight` to `false` for plain captions.

Wikimedia Commons needs no key. Only pictures marked public domain, CC0, CC BY or CC BY-SA are used, and each is credited in the description automatically.

## YouTube rules to keep in mind

- Uploads always start as **private**; `--publish-at` schedules when they go public.
- `--ai-imagery` sets YouTube's "altered or synthetic content" flag. Use it only if you add realistic AI-made pictures of real people, places or events. AI voice and AI-written scripts don't need it.
- YouTube won't monetise templated, repetitive videos (including image slideshows with little commentary). Give each video your own angle (`--angle`), check the facts, and vary the scene types.
- Captions are burned into the picture. `--captions` also uploads them as a caption track (viewers who turn on CC would then see them twice).

## Settings

`config/channel.json`: languages, target and maximum length, voices, review steps, YouTube category (27 = Education).
