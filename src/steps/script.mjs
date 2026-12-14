import path from 'node:path';
import { readJson, writeJson, videoDir, requireEnv, log, ROOT, exists } from '../lib/util.mjs';

const LANG_NAMES = { en: 'English', hi: 'Hindi (Devanagari script, natural spoken Hindi, not overly Sanskritised)' };
// Rough speaking speed, used to size the script to the target length.
const WORDS_PER_MINUTE = { en: 145, hi: 125 };

export const VISUAL_KINDS = ['title', 'image', 'fact', 'timeline', 'quote'];

export function buildPrompt({ topic, lang, minutes, angle }) {
  const words = Math.round(minutes * WORDS_PER_MINUTE[lang]);
  return `You write narration scripts for a faceless YouTube history channel.
Topic: ${topic}
${angle ? `The creator's own angle or notes: ${angle}\n` : ''}Language: ${LANG_NAMES[lang]}
Length: about ${words} spoken words (${minutes} minutes). Never more than 10 minutes.

Rules:
- Accuracy first. Only state facts that are well established. When historians disagree, say so in the narration ("many historians think", "it is debated").
- Open with a hook in the first 2 sentences. End with a short question to the viewer.
- Teach something; avoid filler and clickbait. Vary the scene types so the video does not feel templated.
- Each scene's narration is 1 to 4 sentences (about 10 to 30 seconds).
- Do not invent quotes. A "quote" scene must use a real, well-known quotation with its source.

Return only JSON matching this shape:
{
  "title": "video title, under 60 characters",
  "thumbnailText": "2 to 5 punchy words for the thumbnail",
  "description": "2 to 3 sentence YouTube description",
  "tags": ["5 to 12 tags"],
  "scenes": [
    {
      "chapter": "short chapter name; repeat the same name for scenes in one chapter; 3 to 6 chapters in total",
      "narration": "what the voice says",
      "visual": {
        "kind": "one of title | image | fact | timeline | quote",
        "query": "always: an English search phrase for a public-domain photo, painting, map or artefact on Wikimedia Commons. Image scenes show several pictures from it; other scenes show it blurred behind the text",
        "clipQuery": "optional: 2-4 English words for a generic stock video clip that sets the mood (e.g. monsoon rain, blacksmith forging, desert caravan, candle in the dark). Never a specific person or event",
        "label": "for image: short on-screen caption such as a place or date",
        "text": "for title, fact and quote: the on-screen text (short)",
        "source": "for quote: who said or wrote it",
        "items": [{ "when": "date", "what": "event" }]
      }
    }
  ]
}
Use "items" only for timeline scenes (3 to 5 items). Use at least 40% image scenes.`;
}

export function validateScript(script) {
  const problems = [];
  if (!script.title) problems.push('missing title');
  if (!Array.isArray(script.scenes) || script.scenes.length < 3) problems.push('needs at least 3 scenes');
  (script.scenes ?? []).forEach((s, i) => {
    if (!s.narration?.trim()) problems.push(`scene ${i + 1}: empty narration`);
    const v = s.visual ?? {};
    if (!VISUAL_KINDS.includes(v.kind)) problems.push(`scene ${i + 1}: unknown visual kind "${v.kind}"`);
    if (v.kind === 'image' && !v.query) problems.push(`scene ${i + 1}: image scene needs a query`);
    if (v.kind === 'timeline' && !(v.items?.length >= 2)) problems.push(`scene ${i + 1}: timeline needs items`);
  });
  if (problems.length) throw new Error('Script is not usable:\n- ' + problems.join('\n- '));
  return script;
}

function parseJsonReply(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  return JSON.parse(cleaned);
}

async function callGemini(prompt, model) {
  const key = requireEnv('GEMINI_API_KEY', 'Create one in Google AI Studio.');
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.7 },
      }),
    },
  );
  if (!res.ok) throw new Error(`Gemini error ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '';
}

async function callAnthropic(prompt, model) {
  const key = requireEnv('ANTHROPIC_API_KEY');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) throw new Error(`Anthropic error ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.content?.filter((c) => c.type === 'text').map((c) => c.text).join('') ?? '';
}

/**
 * Writes videos/<slug>/<lang>/script.json.
 * provider "fixture" copies fixtures/<slug>.<lang>.json, for offline tests.
 */
export async function writeScript({ slug, topic, lang, config, angle, provider }) {
  const out = path.join(videoDir(slug, lang), 'script.json');
  provider ??= process.env.LLM_PROVIDER || config.llm.provider;
  let script;
  if (provider === 'fixture') {
    const fixture = path.join(ROOT, 'fixtures', `${slug}.${lang}.json`);
    if (!exists(fixture)) throw new Error(`No fixture at ${fixture}`);
    script = await readJson(fixture);
  } else {
    const model = process.env.LLM_MODEL || config.llm.model;
    if (!model) throw new Error('Set LLM_MODEL (or llm.model in config/channel.json) to the model you want.');
    const minutes = Math.min(config.targetMinutes, config.maxMinutes);
    const prompt = buildPrompt({ topic, lang, minutes, angle });
    log(`writing ${lang} script with ${provider} (${model})`);
    const reply = provider === 'anthropic' ? await callAnthropic(prompt, model) : await callGemini(prompt, model);
    script = parseJsonReply(reply);
  }
  validateScript(script);
  script.topic = topic;
  script.language = lang;
  script.approved = !config.review.script;
  await writeJson(out, script);
  log(`script saved: ${out} (${script.scenes.length} scenes)`);
  return script;
}
