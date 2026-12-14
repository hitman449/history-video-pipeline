import path from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import sdk from 'microsoft-cognitiveservices-speech-sdk';
import { run, mediaDuration, requireEnv, writeJson, log, ROOT } from '../lib/util.mjs';

// Only &, < and > need escaping inside an SSML element.
function escapeXml(text) {
  return text.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]);
}

const XML_LANG = { en: 'en-IN', hi: 'hi-IN' };

/**
 * Azure AI Speech, through Microsoft's SDK so we also get the moment each word
 * is spoken (used for word-by-word captions). Free tier: 0.5M characters a month.
 */
async function azureTts({ text, lang, file, config }) {
  const key = requireEnv('AZURE_SPEECH_KEY', 'Create a Speech resource in the Azure portal (free F0 tier).');
  const region = process.env.AZURE_SPEECH_REGION || config.voice.azureRegion;
  const voice = config.voice.voices[lang];
  const rate = config.voice.azureRate ?? '-3%';
  const speechConfig = sdk.SpeechConfig.fromSubscription(key, region);
  speechConfig.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Riff24Khz16BitMonoPcm;
  const synth = new sdk.SpeechSynthesizer(speechConfig, null);
  const words = [];
  let cursor = 0;
  synth.wordBoundary = (_s, e) => {
    if (e.boundaryType !== sdk.SpeechSynthesisBoundaryType.Word) return;
    // Find the word in our own text, in order, so captions can match it up.
    const at = text.indexOf(e.text, cursor);
    const start = e.audioOffset / 1e7;
    const end = start + (e.duration ? e.duration / 1e7 : 0.25);
    if (at >= 0) {
      words.push({ charStart: at, charEnd: at + e.text.length, start, end });
      cursor = at + e.text.length;
    }
  };
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${XML_LANG[lang]}"><voice name="${voice}"><prosody rate="${rate}">${escapeXml(text)}</prosody></voice></speak>`;
  const result = await new Promise((resolve, reject) => synth.speakSsmlAsync(ssml, resolve, reject));
  synth.close();
  if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
    throw new Error(`Azure TTS failed: ${result.errorDetails || result.reason}`);
  }
  await writeFile(file, Buffer.from(result.audioData));
  return words;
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
  // "auto": Azure when its key is set, otherwise the free Kokoro voice.
  if (provider === 'auto') provider = process.env.AZURE_SPEECH_KEY ? 'azure' : 'kokoro';
  await mkdir(path.join(dir, 'audio'), { recursive: true });
  const jobs = script.scenes.map((scene, i) => ({
    text: scene.narration,
    file: path.join(dir, 'audio', `scene-${String(i + 1).padStart(2, '0')}.wav`),
  }));
  if (provider === 'kokoro') {
    await kokoroBatch({ jobs, lang: script.language, config, dir });
  } else {
    const tts = provider === 'espeak' ? espeakTts : azureTts;
    for (const job of jobs) job.words = (await tts({ ...job, lang: script.language, config })) ?? null;
  }
  const scenes = [];
  for (const job of jobs) scenes.push({ file: job.file, duration: await mediaDuration(job.file), words: job.words ?? null });
  const total = scenes.reduce((a, s) => a + s.duration, 0);
  await writeJson(path.join(dir, 'voice.json'), { provider, total, scenes });
  log(`voice done with ${provider}: ${scenes.length} clips, ${total.toFixed(1)} s of speech`);
  if (total > config.maxMinutes * 60) log(`warning: speech runs ${(total / 60).toFixed(1)} min, over the ${config.maxMinutes} min limit`);
  return scenes;
}
