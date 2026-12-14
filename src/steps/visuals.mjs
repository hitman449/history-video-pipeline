import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { writeJson, log } from '../lib/util.mjs';

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
// Licences that allow reuse in a monetised video, with credit where needed.
const OK_LICENCE = /^(public domain|pd|cc0|cc by(-sa)? ?[1-4]\.0|cc by(-sa)?)/i;

function stripHtml(s = '') {
  return s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

// Pictures that are rarely what a history video wants.
const SKIP_TITLE = /\b(logo|icon|signature|flag of|coat of arms|stamp|qr code|screenshot|svg)\b/i;

/** Fetch with up to three tries, waiting longer each time (Commons sometimes says "slow down"). */
async function fetchRetry(url, userAgent) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    try {
      last = await fetch(url, { headers: { 'User-Agent': userAgent } });
      if (last.ok || (last.status < 500 && last.status !== 429)) return last;
    } catch (err) {
      last = null;
      if (attempt === 2) throw err;
    }
  }
  return last;
}

/** "Qutb Minar iron pillar fence" -> itself, then "Qutb Minar iron pillar", then "Qutb Minar iron". */
function widerQueries(query, fallback) {
  const words = query.trim().split(/\s+/);
  const out = [];
  for (let n = words.length; n >= Math.min(2, words.length); n--) out.push(words.slice(0, n).join(' '));
  if (fallback && !out.includes(fallback)) out.push(fallback);
  return out;
}

/** Search Commons once and return usable candidates, best match first. */
async function searchCommons(query, userAgent) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: `${query} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '30',
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime|size',
    iiurlwidth: '2560',
    iiurlheight: '1600',
    origin: '*',
  });
  const res = await fetchRetry(`${COMMONS_API}?${params}`, userAgent);
  if (!res.ok) throw new Error(`Commons search failed: ${res.status}`);
  const data = await res.json();
  const pages = Object.values(data.query?.pages ?? {}).sort((a, b) => a.index - b.index);
  const out = [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info || !/image\/(jpeg|png)/.test(info.mime)) continue;
    if (SKIP_TITLE.test(page.title)) continue;
    const aspect = info.width / info.height;
    if (aspect < 0.45 || aspect > 3.2) continue;
    const licence = stripHtml(info.extmetadata?.LicenseShortName?.value);
    if (!OK_LICENCE.test(licence)) continue;
    out.push({ page, info, licence, sharp: info.width >= 1600 && info.height >= 900 });
  }
  // Sharp pictures first, keeping search order within each group.
  return [...out.filter((c) => c.sharp), ...out.filter((c) => !c.sharp && c.info.width >= 1000)];
}

async function download(candidate, destBase, userAgent) {
  const { page, info, licence } = candidate;
  const img = await fetchRetry(info.thumburl || info.url, userAgent).catch(() => null);
  if (!img?.ok) return null;
  const file = `${destBase}.${info.mime === 'image/png' ? 'png' : 'jpg'}`;
  await writeFile(file, Buffer.from(await img.arrayBuffer()));
  return {
    file,
    title: page.title,
    credit: {
      title: page.title.replace(/^File:/, ''),
      author: stripHtml(info.extmetadata?.Artist?.value) || 'Unknown',
      licence,
      page: info.descriptionurl,
    },
  };
}

/**
 * Find up to `count` reusable pictures for a query. Pictures already used in this
 * video are skipped unless `allowReuse` (used for blurred card backgrounds).
 */
async function findCommonsImages(query, count, { userAgent, destBase, used, allowReuse = false, fallback }) {
  const found = [];
  for (const q of widerQueries(query, fallback)) {
    for (const c of await searchCommons(q, userAgent)) {
      if (found.length >= count) return found;
      if (found.some((f) => f.title === c.page.title)) continue;
      if (used.has(c.page.title) && !allowReuse) continue;
      const got = await download(c, `${destBase}-${found.length + 1}`, userAgent);
      if (!got) continue;
      used.add(got.title);
      found.push(got);
    }
    if (found.length >= count) break;
  }
  return found;
}

/** Seconds a single picture stays on screen before the next one dissolves in. */
const SECONDS_PER_PICTURE = 7;

/**
 * Choose pictures for every scene. Picture scenes get one picture every few
 * seconds; text cards get a blurred picture behind them.
 * Writes visuals.json: { scenes: [{ kind, shots: [file], backdrop }], credits }.
 */
export async function makeVisuals({ dir, script, config, voice, provider }) {
  provider ??= process.env.VISUALS_PROVIDER || config.visuals.provider;
  await mkdir(path.join(dir, 'images'), { recursive: true });
  const userAgent = config.visuals.userAgent;
  const used = new Set();
  const credits = [];
  const scenes = [];
  let missing = 0;
  let pictures = 0;
  // The first picture search in the script stands for the whole topic; scenes
  // whose own search finds nothing fall back to it.
  const topicQuery = script.scenes.find((s) => s.visual.kind === 'image' && s.visual.query)?.visual.query;
  for (const [i, scene] of script.scenes.entries()) {
    const n = String(i + 1).padStart(2, '0');
    const { kind, query } = scene.visual;
    const seconds = voice?.[i]?.duration ?? 20;
    const entry = { kind, shots: [], backdrop: null };
    if (provider === 'wikimedia' && query) {
      try {
        if (kind === 'image') {
          const want = Math.max(1, Math.min(5, Math.round(seconds / SECONDS_PER_PICTURE)));
          const found = await findCommonsImages(query, want, { userAgent, destBase: path.join(dir, 'images', `scene-${n}`), used, fallback: topicQuery });
          entry.shots = found.map((f) => f.file);
          credits.push(...found.map((f) => f.credit));
        }
        if (!entry.shots.length) {
          const [found] = await findCommonsImages(query, 1, { userAgent, destBase: path.join(dir, 'images', `scene-${n}-bg`), used, allowReuse: true, fallback: topicQuery });
          if (found) {
            entry.backdrop = found.file;
            if (!credits.some((c) => c.title === found.credit.title)) credits.push(found.credit);
          }
        }
      } catch (err) {
        log(`scene ${n}: picture search failed (${err.message.split('\n')[0]})`);
      }
    }
    if (kind === 'image' && !entry.shots.length) missing++;
    pictures += entry.shots.length + (entry.backdrop ? 1 : 0);
    log(`scene ${n} (${kind}): ${entry.shots.length} pictures${entry.backdrop ? ', 1 background' : ''}`);
    scenes.push(entry);
  }
  await writeJson(path.join(dir, 'visuals.json'), { provider, scenes, credits, missingImages: missing });
  log(`visuals done: ${scenes.length} scenes, ${pictures} pictures${missing ? `, ${missing} picture scenes fell back to text cards` : ''}`);
  return { scenes, credits };
}
