import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { writeJson, timestamp, log } from '../lib/util.mjs';
import { drawThumbnail } from '../lib/cards.mjs';

const TEXT = {
  en: { chapters: 'Chapters', credits: 'Picture and video credits (Wikimedia Commons, Pexels)', voice: 'Narration uses an AI-generated voice. Script reviewed by the creator.' },
  hi: { chapters: 'अध्याय', credits: 'चित्रों और वीडियो का श्रेय (Wikimedia Commons, Pexels)', voice: 'इस वीडियो में AI से बनी आवाज़ का इस्तेमाल हुआ है। स्क्रिप्ट की जाँच क्रिएटर ने की है।' },
};

/** YouTube shows chapters only if: first at 0:00, at least 3, each at least 10 s. */
export function buildChapters(script, scenes) {
  const chapters = [];
  script.scenes.forEach((s, i) => {
    const name = s.chapter?.trim();
    if (!name) return;
    if (!chapters.length || chapters.at(-1).name !== name) chapters.push({ name, start: scenes[i].start });
  });
  if (!chapters.length) return [];
  chapters[0].start = 0;
  const end = scenes.at(-1).start + scenes.at(-1).duration;
  const ok = chapters.length >= 3 && chapters.every((c, i) => (chapters[i + 1]?.start ?? end) - c.start >= 10);
  return ok ? chapters : [];
}

export async function makeMetadata({ dir, script, timings, visuals }) {
  const t = TEXT[script.language] ?? TEXT.en;
  const chapters = buildChapters(script, timings.scenes);
  const parts = [script.description.trim()];
  if (chapters.length) parts.push(`${t.chapters}\n${chapters.map((c) => `${timestamp(c.start)} ${c.name}`).join('\n')}`);
  if (visuals.credits.length) {
    parts.push(`${t.credits}\n${visuals.credits.map((c) => `• ${c.title} by ${c.author}, ${c.licence}: ${c.page}`).join('\n')}`);
  }
  parts.push(t.voice);
  const meta = {
    title: script.title.slice(0, 100),
    description: parts.join('\n\n').slice(0, 4900),
    tags: script.tags ?? [],
    language: script.language,
    chapters,
  };
  await writeJson(path.join(dir, 'metadata.json'), meta);
  await writeFile(path.join(dir, 'description.txt'), meta.description + '\n');

  const firstPicture = visuals.scenes.flatMap((s) => [...s.shots, s.backdrop]).find((s) => s?.type === 'image')?.file ?? null;
  const thumb = path.join(dir, 'thumbnail.jpg');
  await drawThumbnail({ text: script.thumbnailText || script.title, lang: script.language, backgroundPath: firstPicture, out: thumb });
  log(`title, description and thumbnail saved (${chapters.length} chapters)`);
  return { meta, thumb };
}
