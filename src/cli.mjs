#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, readJson, writeJson, videoDir, slugify, exists, log } from './lib/util.mjs';
import { writeScript } from './steps/script.mjs';
import { makeVoice } from './steps/voice.mjs';
import { makeVisuals } from './steps/visuals.mjs';
import { renderVideo } from './steps/render.mjs';
import { makeMetadata } from './steps/metadata.mjs';
import { uploadVideo, authorise } from './steps/upload.mjs';

const HELP = `History video pipeline

  node src/cli.mjs script "<topic>" [--lang en,hi] [--angle "<your notes>"]
      Writes a script for each language and stops so you can review it.
  node src/cli.mjs approve <slug> <lang> script|video
  node src/cli.mjs build <slug> [--lang en,hi]
      Voice, pictures, video, captions, title, description and thumbnail.
  node src/cli.mjs auth
      One-time YouTube sign-in on your own computer.
  node src/cli.mjs upload <slug> <lang> [--publish-at 2027-01-05T18:30:00+05:30] [--captions] [--confirm]
      Uploads as private. Nothing is uploaded without --confirm.
  node src/cli.mjs demo
      Offline test: built-in script, robot voice, text cards. No keys needed.

Overrides: LLM_PROVIDER=gemini|anthropic|fixture, LLM_MODEL, VOICE_PROVIDER=azure|kokoro|espeak,
VISUALS_PROVIDER=wikimedia|cards, VIDEOS_DIR. Keys go in .env (see .env.example).`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    lang: { type: 'string' },
    angle: { type: 'string' },
    'publish-at': { type: 'string' },
    captions: { type: 'boolean', default: false },
    confirm: { type: 'boolean', default: false },
    'ai-imagery': { type: 'boolean', default: false },
  },
});
const [command, ...rest] = positionals;
const config = await loadConfig();
const langs = (values.lang ?? config.languages.join(',')).split(',').map((s) => s.trim());

async function statusOf(dir) {
  const file = path.join(dir, 'status.json');
  return exists(file) ? readJson(file) : {};
}

async function build(slug, lang) {
  const dir = videoDir(slug, lang);
  const script = await readJson(path.join(dir, 'script.json'));
  if (!script.approved) throw new Error(`Review ${path.join(dir, 'script.json')} first, then run: approve ${slug} ${lang} script`);
  log(`building ${slug} (${lang})`);
  const voice = await makeVoice({ dir, script, config });
  const visuals = await makeVisuals({ dir, script, config, voice });
  const timings = await renderVideo({ dir, script, config, voice, visuals });
  await makeMetadata({ dir, script, timings, visuals });
  log(`done. Watch ${path.join(dir, 'video.mp4')}${config.review.video ? `, then run: approve ${slug} ${lang} video` : ''}`);
}

switch (command) {
  case 'script': {
    const topic = rest.join(' ');
    if (!topic) throw new Error('Give a topic, e.g. script "The Iron Pillar of Delhi"');
    const slug = slugify(topic);
    for (const lang of langs) await writeScript({ slug, topic, lang, config, angle: values.angle });
    log(`next: review the scripts, then approve ${slug} <lang> script`);
    break;
  }
  case 'approve': {
    const [slug, lang, what] = rest;
    const dir = videoDir(slug, lang);
    if (what === 'script') {
      const file = path.join(dir, 'script.json');
      const script = await readJson(file);
      await writeJson(file, { ...script, approved: true });
    } else if (what === 'video') {
      if (!exists(path.join(dir, 'video.mp4'))) throw new Error('No video yet; run build first');
      await writeJson(path.join(dir, 'status.json'), { ...(await statusOf(dir)), videoApproved: true });
    } else throw new Error('approve <slug> <lang> script|video');
    log(`${what} approved for ${slug} (${lang})`);
    break;
  }
  case 'build': {
    for (const lang of langs) await build(rest[0], lang);
    break;
  }
  case 'auth':
    await authorise();
    break;
  case 'upload': {
    const [slug, lang] = rest;
    await uploadVideo({
      dir: videoDir(slug, lang), config,
      publishAt: values['publish-at'], confirm: values.confirm,
      syntheticMedia: values['ai-imagery'], uploadCaptions: values.captions,
    });
    break;
  }
  case 'demo': {
    // Fully offline run used to test the pipeline end to end.
    process.env.LLM_PROVIDER = 'fixture';
    process.env.VOICE_PROVIDER ??= 'espeak';
    process.env.VISUALS_PROVIDER ??= 'cards';
    const slug = 'iron-pillar-of-delhi';
    for (const lang of langs) {
      await writeScript({ slug, topic: 'The Iron Pillar of Delhi', lang, config });
      await writeJson(path.join(videoDir(slug, lang), 'script.json'), { ...(await readJson(path.join(videoDir(slug, lang), 'script.json'))), approved: true });
      await build(slug, lang);
    }
    break;
  }
  default:
    console.log(HELP);
}
