import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { run, mediaDuration, writeJson, log } from '../lib/util.mjs';

const TAIL = 0.6; // seconds of silence after each scene
const FADE = 0.3;

/** Ken Burns moves; varied per scene so videos don't look templated. */
function motion(kind, index, frames) {
  const t = `on/${frames}`;
  const centre = { x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' };
  if (kind !== 'image') return { z: `1+0.04*${t}`, ...centre };
  switch (index % 4) {
    case 0: return { z: `1+0.15*${t}`, ...centre };
    case 1: return { z: `1.15-0.15*${t}`, ...centre };
    case 2: return { z: '1.15', x: `(iw-iw/zoom)*${t}`, y: 'ih/2-(ih/zoom/2)' };
    default: return { z: '1.15', x: `(iw-iw/zoom)*(1-${t})`, y: 'ih/2-(ih/zoom/2)' };
  }
}

async function renderScene({ frame, audio, out, kind, index, config }) {
  const { width, height, fps } = config.video;
  const speech = await mediaDuration(audio);
  const duration = speech + TAIL;
  const frames = Math.ceil(duration * fps);
  const m = motion(kind, index, frames);
  const vf = [
    `scale=${width * 2}:${height * 2}`,
    `zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${frames}:s=${width}x${height}:fps=${fps}`,
    `fade=t=in:st=0:d=${FADE}`,
    `fade=t=out:st=${(duration - FADE).toFixed(3)}:d=${FADE}`,
    'format=yuv420p',
  ].join(',');
  await run('ffmpeg', [
    '-y', '-i', frame, '-i', audio,
    '-filter_complex', `[0:v]${vf}[v];[1:a]aresample=48000,apad=pad_dur=${TAIL}[a]`,
    '-map', '[v]', '-map', '[a]', '-t', duration.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2', out,
  ]);
  return { speech, duration };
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
    `Style: Default,${fontName},60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,4,2,2,120,120,80,1`,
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
  const clipsDir = path.join(dir, 'clips');
  await mkdir(clipsDir, { recursive: true });
  const timings = [];
  for (const [i, v] of visuals.frames.entries()) {
    const out = path.join(clipsDir, `scene-${String(i + 1).padStart(2, '0')}.mp4`);
    timings.push(await renderScene({ frame: v.frame, audio: voice[i].file, out, kind: v.kind, index: i, config }));
    timings[i].clip = out;
    log(`rendered scene ${i + 1}/${visuals.frames.length}`);
  }
  const list = path.join(clipsDir, 'list.txt');
  await writeFile(list, timings.map((t) => `file '${t.clip}'`).join('\n') + '\n');
  const body = path.join(clipsDir, 'body.mp4');
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', body]);

  const cues = timeCaptions(script, timings, script.language);
  const assFile = await writeCaptions(dir, cues, script.language, config);
  const final = path.join(dir, 'video.mp4');
  await run('ffmpeg', [
    '-y', '-i', body,
    '-vf', `ass=${assFile}`,
    '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', final,
  ]);
  let start = 0;
  const scenes = timings.map((t) => {
    const s = { start, duration: t.duration };
    start += t.duration;
    return s;
  });
  await writeJson(path.join(dir, 'timings.json'), { total: start, scenes });
  log(`video saved: ${final} (${(start / 60).toFixed(1)} min)`);
  return { final, scenes, total: start };
}
