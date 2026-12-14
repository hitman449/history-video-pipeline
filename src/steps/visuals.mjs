import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { writeJson, log } from '../lib/util.mjs';
import { drawScene } from '../lib/cards.mjs';

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
// Licences that allow reuse in a monetised video, with credit where needed.
const OK_LICENCE = /^(public domain|pd|cc0|cc by(-sa)? ?[1-4]\.0|cc by(-sa)?)/i;

function stripHtml(s = '') {
  return s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Find one reusable picture on Wikimedia Commons.
 * Returns { file, credit } or null.
 */
async function findCommonsImage(query, { userAgent, destBase, used }) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: `${query} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '12',
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime|size',
    iiurlwidth: '2400',
    origin: '*',
  });
  const res = await fetch(`${COMMONS_API}?${params}`, { headers: { 'User-Agent': userAgent } });
  if (!res.ok) throw new Error(`Commons search failed: ${res.status}`);
  const data = await res.json();
  const pages = Object.values(data.query?.pages ?? {}).sort((a, b) => a.index - b.index);
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info || !/image\/(jpeg|png)/.test(info.mime)) continue;
    if (info.width < 1000 || used.has(page.title)) continue;
    const meta = info.extmetadata ?? {};
    const licence = stripHtml(meta.LicenseShortName?.value);
    if (!OK_LICENCE.test(licence)) continue;
    const url = info.thumburl || info.url;
    const img = await fetch(url, { headers: { 'User-Agent': userAgent } });
    if (!img.ok) continue;
    const ext = info.mime === 'image/png' ? 'png' : 'jpg';
    const file = `${destBase}.${ext}`;
    await writeFile(file, Buffer.from(await img.arrayBuffer()));
    used.add(page.title);
    return {
      file,
      credit: {
        title: page.title.replace(/^File:/, ''),
        author: stripHtml(meta.Artist?.value) || 'Unknown',
        licence,
        page: info.descriptionurl,
      },
    };
  }
  return null;
}

/** Produce one PNG frame per scene, plus credits for any downloaded pictures. */
export async function makeVisuals({ dir, script, config, provider }) {
  provider ??= process.env.VISUALS_PROVIDER || config.visuals.provider;
  const { width, height } = config.video;
  await mkdir(path.join(dir, 'images'), { recursive: true });
  await mkdir(path.join(dir, 'frames'), { recursive: true });
  const used = new Set();
  const frames = [];
  const credits = [];
  let missing = 0;
  for (const [i, scene] of script.scenes.entries()) {
    const n = String(i + 1).padStart(2, '0');
    let imagePath = null;
    if (scene.visual.kind === 'image' && provider === 'wikimedia') {
      try {
        const found = await findCommonsImage(scene.visual.query, {
          userAgent: config.visuals.userAgent,
          destBase: path.join(dir, 'images', `scene-${n}`),
          used,
        });
        if (found) {
          imagePath = found.file;
          credits.push(found.credit);
        }
      } catch (err) {
        log(`scene ${n}: picture search failed (${err.message.split('\n')[0]})`);
      }
    }
    if (scene.visual.kind === 'image' && !imagePath) missing++;
    const png = await drawScene(scene.visual, { lang: script.language, width, height, imagePath, chapter: scene.chapter });
    const frame = path.join(dir, 'frames', `scene-${n}.png`);
    await writeFile(frame, png);
    frames.push({ frame, image: imagePath, kind: scene.visual.kind });
  }
  await writeJson(path.join(dir, 'visuals.json'), { provider, frames, credits, missingImages: missing });
  log(`visuals done: ${frames.length} frames, ${credits.length} pictures${missing ? `, ${missing} image scenes used text cards instead` : ''}`);
  return { frames, credits };
}
