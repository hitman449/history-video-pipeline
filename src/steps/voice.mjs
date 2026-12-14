import path from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { run, mediaDuration, requireEnv, writeJson, log, ROOT } from '../lib/util.mjs';

function escapeXml(text) {
  return text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
}

const XML_LANG = { en: 'en-IN', hi: 'hi-IN' };

/** Azure AI Speech REST API. Free tier: 0.5M characters a month. */
async function azureTts({ text, lang, file, config }) {
  const key = requireEnv('AZURE_SPEECH_KEY', 'Create a Speech resource in the Azure portal (free F0 tier).');
  const region = process.env.AZURE_SPEECH_REGION || config.voice.azureRegion;
  const voice = config.voice.voices[lang];
  const ssml = `<speak version="1.0" xml:lang="${XML_LANG[lang]}"><voice name="${voice}"><prosody rate="-3%">${escapeXml(text)}</prosody></voice></speak>`;
  const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'riff-24khz-16bit-mono-pcm',
      'User-Agent': 'history-video-pipeline',
    },
    body: ssml,
  });
  if (!res.ok) throw new Error(`Azure TTS error ${res.status}: ${await res.text()}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

/** Robotic but free and offline. Only for testing the pipeline. */
async function espeakTts({ text, lang, file }) {
  await run('espeak-ng', ['-v', lang, '-s', lang === 'hi' ? '140' : '155', '-w', file, text]);
}

/**
 * Kokoro: free open-weight voice that runs on the CPU (see src/tts/kokoro_tts.py).
 * All scenes go in one batch so the model loads once.
 */
async function kokoroBatch({ jobs, lang, config, dir }) {
  const settings = config.voice.kokoro?.[lang];
  if (!settings) throw new Error(`No Kokoro voice set for "${lang}" in config/channel.json`);
  const jobsFile = path.join(dir, 'audio', 'kokoro-jobs.json');
  await writeFile(jobsFile, JSON.stringify(jobs.map((j) => ({ ...j, lang_code: settings.lang, voice: settings.voice, speed: settings.speed ?? 1 }))));
  await run(process.env.PYTHON || 'python3', [path.join(ROOT, 'src', 'tts', 'kokoro_tts.py'), jobsFile], { quiet: false });
}

export async function makeVoice({ dir, script, config, provider }) {
  provider ??= process.env.VOICE_PROVIDER || config.voice.provider;
  await mkdir(path.join(dir, 'audio'), { recursive: true });
  const jobs = script.scenes.map((scene, i) => ({
    text: scene.narration,
    file: path.join(dir, 'audio', `scene-${String(i + 1).padStart(2, '0')}.wav`),
  }));
  if (provider === 'kokoro') {
    await kokoroBatch({ jobs, lang: script.language, config, dir });
  } else {
    const tts = provider === 'espeak' ? espeakTts : azureTts;
    for (const job of jobs) await tts({ ...job, lang: script.language, config });
  }
  const scenes = [];
  for (const job of jobs) scenes.push({ file: job.file, duration: await mediaDuration(job.file) });
  const total = scenes.reduce((a, s) => a + s.duration, 0);
  await writeJson(path.join(dir, 'voice.json'), { provider, total, scenes });
  log(`voice done with ${provider}: ${scenes.length} clips, ${total.toFixed(1)} s of speech`);
  if (total > config.maxMinutes * 60) log(`warning: speech runs ${(total / 60).toFixed(1)} min, over the ${config.maxMinutes} min limit`);
  return scenes;
}
