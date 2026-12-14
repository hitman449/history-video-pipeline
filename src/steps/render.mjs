import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { run, writeJson, exists, log, ROOT } from '../lib/util.mjs';
import { makePlate, makeBackdrop, makeVignette, labelLayer, cardLayers, PLATE } from '../lib/cards.mjs';

const TAIL = 0.6; // seconds of silence after each scene
const DISSOLVE = 0.7; // seconds each new shot takes to dissolve in
const TEXT_IN = 0.6; // seconds each text layer takes to fade and slide in
const START_FADE = 0.5;
const END_FADE = 1.2;

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const easeOut = (x) => 1 - (1 - x) ** 3;

/**
 * A camera move over a plate: start and end crop rectangles, in plate pixels.
 * Moves cycle so neighbouring shots never repeat the same move.
 */
function cameraMove(index, kind) {
  const W = PLATE.width;
  const H = PLATE.height;
  const rect = (zoom, fx, fy) => {
    const w = W / zoom;
    const h = H / zoom;
    return { x: (W - w) * fx, y: (H - h) * fy, w, h };
  };
  if (kind === 'card' || kind === 'clip') return { from: rect(1.0, 0.5, 0.5), to: rect(1.06, 0.5, 0.5) };
  const moves = [
    { from: rect(1.0, 0.5, 0.5), to: rect(1.14, 0.45, 0.4) }, // slow push in
    { from: rect(1.16, 0.0, 0.5), to: rect(1.16, 1.0, 0.5) }, // pan right
    { from: rect(1.14, 0.55, 0.45), to: rect(1.0, 0.5, 0.5) }, // pull out
    { from: rect(1.16, 1.0, 0.3), to: rect(1.16, 0.0, 0.6) }, // pan left, drifting down
    { from: rect(1.04, 0.5, 0.6), to: rect(1.18, 0.6, 0.35) }, // push in, rising
  ];
  return moves[index % moves.length];
}

function lerpRect(a, b, p) {
  return { x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p, w: a.w + (b.w - a.w) * p, h: a.h + (b.h - a.h) * p };
}

/**
 * Streams the frames of a video clip, already cropped to the frame and colour
 * graded to sit with old pictures. Card backgrounds are also blurred and darkened.
 */
class ClipReader {
  constructor(file, { width, height, fps, seconds, background }) {
    this.size = width * height * 4;
    this.width = width;
    this.height = height;
    this.canvas = createCanvas(width, height);
    this.ctx = this.canvas.getContext('2d');
    this.index = -1;
    this.chunks = [];
    this.buffered = 0;
    this.ended = false;
    const grade = background
      ? 'boxblur=16:2,eq=saturation=0.5:brightness=-0.3:contrast=0.85'
      : 'eq=saturation=0.82:contrast=1.04,colorbalance=rs=0.04:bs=-0.04';
    this.proc = spawn('ffmpeg', [
      '-loglevel', 'fatal', '-stream_loop', '-1', '-i', file, '-t', seconds.toFixed(3), '-an',
      '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},${grade},format=rgba`,
      '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    this.proc.stdout.on('data', (d) => {
      this.chunks.push(d);
      this.buffered += d.length;
      if (this.buffered > this.size * 4) this.proc.stdout.pause();
      this.wake?.();
    });
    this.proc.stdout.on('end', () => {
      this.ended = true;
      this.wake?.();
    });
  }

  async #readFrame() {
    while (this.buffered < this.size) {
      if (this.ended) return false;
      this.proc.stdout.resume();
      await new Promise((r) => (this.wake = r));
      this.wake = null;
    }
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const frame = all.subarray(0, this.size);
    const rest = all.subarray(this.size);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    if (this.buffered < this.size * 2) this.proc.stdout.resume();
    this.ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.buffer, frame.byteOffset, this.size), this.width, this.height), 0, 0);
    return true;
  }

  /** The frame for a given frame number; holds the last frame if the clip runs out. */
  async at(index) {
    while (this.index < index) {
      if (!(await this.#readFrame())) break;
      this.index++;
    }
    return this.canvas;
  }

  close() {
    this.proc.stdout.destroy();
    this.proc.kill('SIGKILL');
  }
}

/** Lay every shot of the video on one timeline. */
function planShots({ script, visuals, timings, config }) {
  const { width, height, fps } = config.video;
  const lang = script.language;
  const shots = [];
  let moveIndex = 0;
  const reader = (file, seconds, background) => new ClipReader(file, { width, height, fps, seconds: seconds + DISSOLVE + 0.5, background });
  for (const [i, scene] of script.scenes.entries()) {
    const v = visuals.scenes[i];
    const { start, duration } = timings[i];
    if (v.kind === 'image' && v.shots.length) {
      const each = duration / v.shots.length;
      for (const [k, shot] of v.shots.entries()) {
        const label = k === 0 && scene.visual.label;
        shots.push({
          start: start + k * each,
          end: start + (k + 1) * each,
          load: async () => ({
            ...(shot.type === 'clip' ? { clip: reader(shot.file, each, false) } : { plate: await makePlate(shot.file) }),
            // The place label shows on the first picture of the scene only.
            layers: label ? [{ canvas: labelLayer(scene.visual.label, { lang, width, height }), delay: 0.6 }] : [],
          }),
          move: shot.type === 'clip' ? cameraMove(0, 'clip') : cameraMove(moveIndex++, 'image'),
        });
      }
    } else {
      const bg = v.backdrop;
      shots.push({
        start,
        end: start + duration,
        load: async () => ({
          ...(bg?.type === 'clip' ? { clip: reader(bg.file, duration, true) } : { plate: await makeBackdrop(bg?.file ?? null) }),
          layers: cardLayers(scene.visual, { lang, width, height, chapter: scene.chapter }),
        }),
        move: cameraMove(0, bg?.type === 'clip' ? 'clip' : 'card'),
      });
    }
  }
  return shots;
}

async function drawShot(ctx, shot, t, width, height, alpha, fps) {
  const span = shot.end - shot.start;
  // Keep moving a little past the end while the next shot dissolves in.
  const p = Math.min((t - shot.start) / span, 1 + DISSOLVE / span);
  ctx.globalAlpha = alpha;
  if (shot.clip) {
    const frame = await shot.clip.at(Math.max(0, Math.round((t - shot.start) * fps)));
    // Clips move by themselves; add only a very slow push in.
    const z = 1 + 0.04 * p;
    const w = width / z;
    const h = height / z;
    ctx.drawImage(frame, (width - w) / 2, (height - h) / 2, w, h, 0, 0, width, height);
  } else {
    const r = lerpRect(shot.move.from, shot.move.to, p);
    ctx.drawImage(shot.plate, r.x, r.y, r.w, r.h, 0, 0, width, height);
  }
  for (const layer of shot.layers) {
    const local = clamp01((t - shot.start - layer.delay) / TEXT_IN);
    if (local <= 0) continue;
    const e = easeOut(local);
    ctx.globalAlpha = alpha * e;
    ctx.drawImage(layer.canvas, 0, (1 - e) * 36);
  }
  ctx.globalAlpha = 1;
}

function unload(shot) {
  shot.clip?.close();
  shot.plate = shot.layers = shot.clip = null;
  shot.loaded = false;
}

/** Draw every frame and stream it to ffmpeg, which adds audio and captions. */
async function encode({ shots, total, audio, assFile, out, config }) {
  const { width, height, fps } = config.video;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const vignette = makeVignette(width, height);
  const ffmpeg = spawn('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
    '-i', audio,
    '-vf', `ass=${assFile}`,
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', process.env.X264_PRESET || 'medium', '-crf', '19', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-shortest', out,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const exited = once(ffmpeg, 'close');
  const frames = Math.ceil(total * fps);
  let k = 0;
  try {
    for (let f = 0; f < frames; f++) {
      const t = f / fps;
      while (k < shots.length - 1 && t >= shots[k + 1].start) k++;
      // Keep only the shots on screen now, and the next one, in memory.
      for (let j = Math.max(0, k - 1); j <= Math.min(shots.length - 1, k + 1); j++) {
        if (!shots[j].loaded) Object.assign(shots[j], await shots[j].load(), { loaded: true });
      }
      if (k >= 2 && shots[k - 2].loaded) unload(shots[k - 2]);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
      const shot = shots[k];
      const into = t - shot.start;
      if (k > 0 && into < DISSOLVE) {
        await drawShot(ctx, shots[k - 1], t, width, height, 1, fps);
        await drawShot(ctx, shot, t, width, height, easeOut(into / DISSOLVE), fps);
      } else await drawShot(ctx, shot, t, width, height, 1, fps);
      ctx.drawImage(vignette, 0, 0);
      const fade = Math.min(clamp01(t / START_FADE), clamp01((total - t) / END_FADE));
      if (fade < 1) {
        ctx.fillStyle = `rgba(0,0,0,${(1 - fade).toFixed(3)})`;
        ctx.fillRect(0, 0, width, height);
      }
      if (!ffmpeg.stdin.write(Buffer.from(canvas.data()))) await once(ffmpeg.stdin, 'drain');
      if (f % (fps * 30) === 0) log(`drawing ${Math.round(t)} / ${Math.round(total)} s`);
    }
  } finally {
    shots.forEach((s) => s.loaded && unload(s));
  }
  ffmpeg.stdin.end();
  const [code] = await exited;
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
}

/** Background music: config music.file, or a track from music.folder picked by the video's title. */
function pickMusic(config, script) {
  const m = config.music ?? {};
  if (m.file) {
    const f = path.resolve(ROOT, m.file);
    return exists(f) ? f : null;
  }
  if (!m.folder) return null;
  const dir = path.resolve(ROOT, m.folder);
  if (!exists(dir)) return null;
  const tracks = readdirSync(dir).filter((f) => /\.(mp3|m4a|wav|ogg|flac)$/i.test(f)).sort();
  if (!tracks.length) return null;
  let h = 0;
  for (const c of script.title ?? '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return path.join(dir, tracks[h % tracks.length]);
}

/**
 * One narration track: every scene's speech plus a short pause, levelled for
 * YouTube. Music, if any, plays underneath and dips whenever the voice speaks.
 */
async function buildAudio({ dir, voice, timings, config, script }) {
  const out = path.join(dir, 'narration.m4a');
  const total = timings.reduce((a, t) => a + t.duration, 0);
  const args = ['-y', '-loglevel', 'error'];
  voice.forEach((v) => args.push('-i', v.file));
  const parts = voice.map((v, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=mono,apad,atrim=0:${timings[i].duration.toFixed(3)}[a${i}]`);
  let graph = `${parts.join(';')};${voice.map((_, i) => `[a${i}]`).join('')}concat=n=${voice.length}:v=0:a=1[speech]`;
  const music = pickMusic(config, script);
  if (music) {
    log(`music: ${path.basename(music)}`);
    args.push('-stream_loop', '-1', '-i', music);
    const vol = config.music.volume ?? 0.25;
    graph += `;[speech]asplit=2[sp][key]`
      + `;[${voice.length}:a]aresample=48000,aformat=channel_layouts=mono,volume=${vol},atrim=0:${total.toFixed(3)},afade=t=in:d=2,afade=t=out:st=${Math.max(0, total - 3).toFixed(3)}:d=3[bed]`
      + `;[bed][key]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=600[ducked]`
      + `;[sp][ducked]amix=inputs=2:duration=first:normalize=0[mix];[mix]loudnorm=I=-14:TP=-1.5:LRA=11[out]`;
  } else {
    graph += ';[speech]loudnorm=I=-14:TP=-1.5:LRA=11[out]';
  }
  args.push('-filter_complex', graph, '-map', '[out]', '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', out);
  await run('ffmpeg', args);
  return out;
}

const BREAK_AFTER = /[.!?।,;:]$/;
const SENTENCE_END = /[.!?।]['"”’)]?$/;

/**
 * Words of the narration with the time each is spoken. Uses the voice's own
 * word timings where it gives them (Azure); otherwise spreads words over the
 * speech by length, with a little extra time after punctuation.
 */
export function timeWords(text, speech, voiceWords) {
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ text: m[0], charStart: m.index, charEnd: m.index + m[0].length }));
  if (voiceWords?.length) {
    for (const w of words) {
      const hit = voiceWords.find((v) => v.charStart >= w.charStart && v.charStart < w.charEnd) ??
        voiceWords.find((v) => w.charStart >= v.charStart && w.charStart < v.charEnd);
      if (hit) w.start = hit.start;
    }
    // Fill gaps (numbers, symbols) between timed words.
    for (let i = 0; i < words.length; i++) {
      if (words[i].start != null) continue;
      let j = i;
      while (j < words.length && words[j].start == null) j++;
      const from = i ? words[i - 1].start : 0;
      const to = j < words.length ? words[j].start : speech;
      for (let k = i; k < j; k++) words[k].start = from + ((to - from) * (k - i + 1)) / (j - i + 1);
      i = j;
    }
  } else {
    const weight = (w) => w.text.length + 1 + (BREAK_AFTER.test(w.text) ? 4 : 0);
    const total = words.reduce((a, w) => a + weight(w), 0);
    const lead = Math.min(0.15, speech * 0.02);
    let t = lead;
    for (const w of words) {
      w.start = t;
      t += (weight(w) / total) * (speech - lead);
    }
  }
  words.forEach((w, i) => (w.end = words[i + 1]?.start ?? speech));
  return words;
}

/** Group timed words into short caption lines, breaking at punctuation. */
export function captionLines(words, maxChars) {
  const lines = [];
  let line = [];
  const len = (ws) => ws.reduce((a, w) => a + w.text.length + 1, -1);
  for (const w of words) {
    if (line.length && len([...line, w]) > maxChars) {
      lines.push(line);
      line = [];
    }
    line.push(w);
    if (SENTENCE_END.test(w.text) || (BREAK_AFTER.test(w.text) && len(line) > maxChars * 0.35)) {
      lines.push(line);
      line = [];
    }
  }
  if (line.length) lines.push(line);
  return lines;
}

/** Caption cues for the whole video, each with its words and their times. */
function timeCaptions(script, timings, voice, lang) {
  const maxChars = lang === 'hi' ? 34 : 40;
  const cues = [];
  script.scenes.forEach((scene, i) => {
    const { start, speech } = timings[i];
    const words = timeWords(scene.narration, speech, voice[i].words);
    const lines = captionLines(words, maxChars);
    lines.forEach((ws, k) => {
      const next = lines[k + 1]?.[0].start;
      cues.push({
        start: start + ws[0].start,
        end: start + Math.min(next ?? speech + 0.3, ws.at(-1).end + 0.6),
        text: ws.map((w) => w.text).join(' '),
        words: ws.map((w) => ({ text: w.text, start: start + w.start })),
      });
    });
  });
  return cues;
}

function assTime(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${sec}`;
}

function srtTime(s) {
  const ms = Math.round(s * 1000);
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const sec = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  return `${h}:${m}:${sec},${String(ms % 1000).padStart(3, '0')}`;
}

const assEscape = (t) => t.replace(/[{}]/g, '').replace(/\\/g, '');
// Spoken word in the channel's gold, the rest white. ASS colours are &HBBGGRR&.
const HIGHLIGHT = '{\\1c&H41A4D9&}';

async function writeCaptions(dir, cues, lang, config) {
  const fontName = lang === 'hi' ? 'Noto Sans Devanagari' : 'Noto Sans';
  const events = [];
  for (const c of cues) {
    if (config.captions?.highlight === false) {
      events.push(`Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${assEscape(c.text)}`);
      continue;
    }
    c.words.forEach((w, k) => {
      const from = k === 0 ? c.start : w.start;
      const to = c.words[k + 1]?.start ?? c.end;
      if (to - from < 0.01) return;
      const text = c.words.map((x, j) => (j === k ? `${HIGHLIGHT}${assEscape(x.text)}{\\r}` : assEscape(x.text))).join(' ');
      events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},Default,,0,0,0,,${text}`);
    });
  }
  const ass = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${config.video.width}`, `PlayResY: ${config.video.height}`, 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${fontName},58,&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3,1.5,2,160,160,70,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
  ].join('\n');
  const srt = cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
  const assFile = path.join(dir, 'captions.ass');
  await writeFile(assFile, ass + '\n');
  await writeFile(path.join(dir, 'captions.srt'), srt);
  return assFile;
}

export async function renderVideo({ dir, script, config, voice, visuals }) {
  await mkdir(dir, { recursive: true });
  let start = 0;
  const timings = voice.map((v) => {
    const t = { start, speech: v.duration, duration: v.duration + TAIL };
    start += t.duration;
    return t;
  });
  const total = start;
  const audio = await buildAudio({ dir, voice, timings, config, script });
  const cues = timeCaptions(script, timings, voice, script.language);
  const assFile = await writeCaptions(dir, cues, script.language, config);
  log('preparing pictures and text');
  const shots = planShots({ script, visuals, timings, config });
  log(`${shots.length} shots over ${(total / 60).toFixed(1)} min`);
  const final = path.join(dir, 'video.mp4');
  await encode({ shots, total, audio, assFile, out: final, config });
  const scenes = timings.map(({ start, duration }) => ({ start, duration }));
  await writeJson(path.join(dir, 'timings.json'), { total, shots: shots.length, scenes });
  log(`video saved: ${final} (${(total / 60).toFixed(1)} min)`);
  return { final, scenes, total };
}
