import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createCanvas } from '@napi-rs/canvas';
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
  if (kind === 'card') return { from: rect(1.0, 0.5, 0.5), to: rect(1.06, 0.5, 0.5) };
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

/** Lay every shot of the video on one timeline. */
function planShots({ script, visuals, timings, config }) {
  const { width, height } = config.video;
  const lang = script.language;
  const shots = [];
  let moveIndex = 0;
  for (const [i, scene] of script.scenes.entries()) {
    const v = visuals.scenes[i];
    const { start, duration } = timings[i];
    if (v.kind === 'image' && v.shots.length) {
      const each = duration / v.shots.length;
      for (const [k, file] of v.shots.entries()) {
        shots.push({
          start: start + k * each,
          end: start + (k + 1) * each,
          load: async () => ({
            plate: await makePlate(file),
            // The place label shows on the first picture of the scene only.
            layers: k === 0 && scene.visual.label ? [{ canvas: labelLayer(scene.visual.label, { lang, width, height }), delay: 0.6 }] : [],
          }),
          move: cameraMove(moveIndex++, 'image'),
        });
      }
    } else {
      shots.push({
        start,
        end: start + duration,
        load: async () => ({
          plate: await makeBackdrop(v.backdrop),
          layers: cardLayers(scene.visual, { lang, width, height, chapter: scene.chapter }),
        }),
        move: cameraMove(0, 'card'),
      });
    }
  }
  return shots;
}

function drawShot(ctx, shot, t, width, height, alpha) {
  const span = shot.end - shot.start;
  // Keep moving a little past the end while the next shot dissolves in.
  const p = Math.min((t - shot.start) / span, 1 + DISSOLVE / span);
  const r = lerpRect(shot.move.from, shot.move.to, p);
  ctx.globalAlpha = alpha;
  ctx.drawImage(shot.plate, r.x, r.y, r.w, r.h, 0, 0, width, height);
  for (const layer of shot.layers) {
    const local = clamp01((t - shot.start - layer.delay) / TEXT_IN);
    if (local <= 0) continue;
    const e = easeOut(local);
    ctx.globalAlpha = alpha * e;
    ctx.drawImage(layer.canvas, 0, (1 - e) * 36);
  }
  ctx.globalAlpha = 1;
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
  for (let f = 0; f < frames; f++) {
    const t = f / fps;
    while (k < shots.length - 1 && t >= shots[k + 1].start) k++;
    // Keep only the shots on screen now, and the next one, in memory.
    for (let j = Math.max(0, k - 1); j <= Math.min(shots.length - 1, k + 1); j++) {
      if (!shots[j].plate) Object.assign(shots[j], await shots[j].load());
    }
    if (k >= 2 && shots[k - 2].plate) shots[k - 2].plate = shots[k - 2].layers = null;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    const shot = shots[k];
    const into = t - shot.start;
    if (k > 0 && into < DISSOLVE) {
      drawShot(ctx, shots[k - 1], t, width, height, 1);
      drawShot(ctx, shot, t, width, height, easeOut(into / DISSOLVE));
    } else drawShot(ctx, shot, t, width, height, 1);
    ctx.drawImage(vignette, 0, 0);
    const fade = Math.min(clamp01(t / START_FADE), clamp01((total - t) / END_FADE));
    if (fade < 1) {
      ctx.fillStyle = `rgba(0,0,0,${(1 - fade).toFixed(3)})`;
      ctx.fillRect(0, 0, width, height);
    }
    if (!ffmpeg.stdin.write(Buffer.from(canvas.data()))) await once(ffmpeg.stdin, 'drain');
    if (f % (fps * 30) === 0) log(`drawing ${Math.round(t)} / ${Math.round(total)} s`);
  }
  ffmpeg.stdin.end();
  const [code] = await exited;
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
}

/**
 * One narration track: every scene's speech plus a short pause, levelled for
 * YouTube. Background music, if set in config, plays quietly underneath.
 */
async function buildAudio({ dir, voice, timings, config }) {
  const out = path.join(dir, 'narration.m4a');
  const args = ['-y', '-loglevel', 'error'];
  voice.forEach((v) => args.push('-i', v.file));
  const parts = voice.map((v, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=mono,apad,atrim=0:${timings[i].duration.toFixed(3)}[a${i}]`);
  let graph = `${parts.join(';')};${voice.map((_, i) => `[a${i}]`).join('')}concat=n=${voice.length}:v=0:a=1[speech]`;
  const music = config.music?.file ? path.resolve(ROOT, config.music.file) : null;
  if (music && exists(music)) {
    args.push('-stream_loop', '-1', '-i', music);
    const vol = config.music.volume ?? 0.12;
    graph += `;[${voice.length}:a]aresample=48000,volume=${vol}[bed];[speech][bed]amix=inputs=2:duration=first:normalize=0[mix];[mix]loudnorm=I=-14:TP=-1.5:LRA=11[out]`;
  } else {
    graph += ';[speech]loudnorm=I=-14:TP=-1.5:LRA=11[out]';
  }
  args.push('-filter_complex', graph, '-map', '[out]', '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', out);
  await run('ffmpeg', args);
  return out;
}

/** Split narration into short caption lines. */
export function captionChunks(text, maxChars) {
  const phrases = text.match(/[^.!?।,;:]+[.!?।,;:]*/g) ?? [text];
  const chunks = [];
  for (const phrase of phrases) {
    let line = '';
    for (const word of phrase.trim().split(/\s+/)) {
      const test = line ? `${line} ${word}` : word;
      if (test.length > maxChars && line) {
        chunks.push(line);
        line = word;
      } else line = test;
    }
    if (line) chunks.push(line);
  }
  return chunks;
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

/** Time each chunk by its share of the scene's characters. */
function timeCaptions(script, timings, lang) {
  const maxChars = lang === 'hi' ? 34 : 40;
  const cues = [];
  let start = 0;
  script.scenes.forEach((scene, i) => {
    const { speech, duration } = timings[i];
    const chunks = captionChunks(scene.narration, maxChars);
    const total = chunks.reduce((a, c) => a + c.length, 0);
    let t = start;
    for (const c of chunks) {
      const len = (c.length / total) * speech;
      cues.push({ start: t, end: t + len, text: c });
      t += len;
    }
    start += duration;
  });
  return cues;
}

async function writeCaptions(dir, cues, lang, config) {
  const fontName = lang === 'hi' ? 'Noto Sans Devanagari' : 'Noto Sans';
  const ass = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${config.video.width}`, `PlayResY: ${config.video.height}`, 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${fontName},56,&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3,1.5,2,160,160,70,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${c.text}`),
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
  const audio = await buildAudio({ dir, voice, timings, config });
  const cues = timeCaptions(script, timings, script.language);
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
