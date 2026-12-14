import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { writeFile } from 'node:fs/promises';

const FONT_DIR = process.env.FONT_DIR || '/usr/share/fonts/truetype/noto';
let fontsReady = false;
function registerFonts() {
  if (fontsReady) return;
  for (const [file, family] of [
    ['NotoSerif-Bold.ttf', 'Heading'],
    ['NotoSans-Regular.ttf', 'Body'],
    ['NotoSans-Bold.ttf', 'BodyBold'],
    ['NotoSerifDevanagari-Bold.ttf', 'HeadingHi'],
    ['NotoSansDevanagari-Regular.ttf', 'BodyHi'],
    ['NotoSansDevanagari-Bold.ttf', 'BodyBoldHi'],
  ]) {
    GlobalFonts.registerFromPath(`${FONT_DIR}/${file}`, family);
  }
  fontsReady = true;
}

export const THEME = {
  bgTop: '#1d1912',
  bgBottom: '#0d0b08',
  ink: '#f3ead8',
  muted: '#b9a98a',
  accent: '#d9a441',
};

function font(lang, role, size) {
  const hi = lang === 'hi';
  const family = { heading: hi ? 'HeadingHi' : 'Heading', body: hi ? 'BodyHi' : 'Body', bold: hi ? 'BodyBoldHi' : 'BodyBold' }[role];
  // Fall back to the other script's font for mixed text (numbers, Latin names).
  return `${size}px ${family}, ${hi ? 'Heading' : 'HeadingHi'}`;
}

function background(ctx, w, h) {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, THEME.bgTop);
  g.addColorStop(1, THEME.bgBottom);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Soft vignette so cards don't look flat.
  const v = ctx.createRadialGradient(w / 2, h / 2, h * 0.2, w / 2, h / 2, h * 0.9);
  v.addColorStop(0, 'rgba(217,164,65,0.08)');
  v.addColorStop(1, 'rgba(0,0,0,0.5)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, w, h);
}

function wrap(ctx, text, maxWidth) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

function drawLines(ctx, lines, x, y, lineHeight) {
  lines.forEach((l, i) => ctx.fillText(l, x, y + i * lineHeight));
}

function centeredBlock(ctx, text, { lang, role, size, maxWidth, cx, cy, color }) {
  ctx.font = font(lang, role, size);
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = wrap(ctx, text, maxWidth);
  const lh = size * 1.35;
  drawLines(ctx, lines, cx, cy - ((lines.length - 1) * lh) / 2, lh);
  return lines.length * lh;
}

function rule(ctx, cx, y, width) {
  ctx.fillStyle = THEME.accent;
  ctx.fillRect(cx - width / 2, y, width, 4);
}

/** Draw one scene's still frame. Returns a PNG buffer. */
export async function drawScene(visual, { lang, width, height, imagePath, chapter }) {
  registerFonts();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const cx = width / 2;
  background(ctx, width, height);

  if (visual.kind === 'image' && imagePath) {
    const img = await loadImage(imagePath);
    // Cover-crop the photo to fill the frame.
    const scale = Math.max(width / img.width, height / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    ctx.drawImage(img, (width - w) / 2, (height - h) / 2, w, h);
    if (visual.label) {
      ctx.font = font(lang, 'bold', 40);
      const pad = 28;
      const tw = ctx.measureText(visual.label).width;
      ctx.fillStyle = 'rgba(13,11,8,0.72)';
      ctx.fillRect(60, 60, tw + pad * 2, 76);
      ctx.fillStyle = THEME.accent;
      ctx.fillRect(60, 60, 6, 76);
      ctx.fillStyle = THEME.ink;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(visual.label, 60 + pad, 98);
    }
  } else if (visual.kind === 'timeline') {
    const items = visual.items.slice(0, 5);
    ctx.font = font(lang, 'heading', 64);
    ctx.fillStyle = THEME.ink;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(visual.text || chapter || '', cx, 190);
    const left = 300;
    const right = width - 300;
    const y = height / 2 + 20;
    ctx.fillStyle = THEME.muted;
    ctx.fillRect(left, y - 2, right - left, 4);
    const step = items.length > 1 ? (right - left) / (items.length - 1) : 0;
    items.forEach((it, i) => {
      const x = items.length > 1 ? left + i * step : cx;
      ctx.beginPath();
      ctx.arc(x, y, 18, 0, Math.PI * 2);
      ctx.fillStyle = THEME.accent;
      ctx.fill();
      const colW = Math.min(360, step * 0.95 || 600);
      ctx.font = font(lang, 'bold', 40);
      ctx.fillStyle = THEME.accent;
      drawLines(ctx, wrap(ctx, it.when, colW), x, y - 90, 48);
      ctx.font = font(lang, 'body', 34);
      ctx.fillStyle = THEME.ink;
      drawLines(ctx, wrap(ctx, it.what, colW), x, y + 80, 46);
    });
  } else if (visual.kind === 'quote') {
    ctx.font = font('en', 'heading', 220);
    ctx.fillStyle = THEME.accent;
    ctx.textAlign = 'center';
    ctx.fillText('“', cx, 330);
    const h = centeredBlock(ctx, visual.text, { lang, role: 'heading', size: 68, maxWidth: width * 0.72, cx, cy: height / 2, color: THEME.ink });
    if (visual.source) {
      ctx.font = font(lang, 'body', 40);
      ctx.fillStyle = THEME.muted;
      ctx.fillText(`— ${visual.source}`, cx, height / 2 + h / 2 + 70);
    }
  } else if (visual.kind === 'title') {
    if (chapter) {
      ctx.font = font(lang, 'bold', 36);
      ctx.fillStyle = THEME.accent;
      ctx.textAlign = 'center';
      ctx.fillText(chapter.toUpperCase(), cx, height / 2 - 170);
    }
    const h = centeredBlock(ctx, visual.text, { lang, role: 'heading', size: 104, maxWidth: width * 0.8, cx, cy: height / 2, color: THEME.ink });
    rule(ctx, cx, height / 2 + h / 2 + 30, 220);
  } else {
    // "fact" cards, and image scenes whose picture could not be found.
    const text = visual.text || visual.label || visual.query || '';
    if (chapter) {
      ctx.font = font(lang, 'bold', 34);
      ctx.fillStyle = THEME.muted;
      ctx.textAlign = 'center';
      ctx.fillText(chapter, cx, 170);
    }
    rule(ctx, cx, height / 2 - 170, 120);
    centeredBlock(ctx, text, { lang, role: 'heading', size: 88, maxWidth: width * 0.78, cx, cy: height / 2, color: THEME.ink });
  }
  return canvas.toBuffer('image/png');
}

/** 1280x720 thumbnail: background picture or card, dark gradient, big text. */
export async function drawThumbnail({ text, lang, backgroundPath, out }) {
  registerFonts();
  const width = 1280;
  const height = 720;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  background(ctx, width, height);
  if (backgroundPath) {
    const img = await loadImage(backgroundPath);
    const scale = Math.max(width / img.width, height / img.height);
    ctx.drawImage(img, width - img.width * scale, (height - img.height * scale) / 2, img.width * scale, img.height * scale);
  }
  const g = ctx.createLinearGradient(0, 0, width * 0.75, 0);
  g.addColorStop(0, 'rgba(10,8,5,0.95)');
  g.addColorStop(1, 'rgba(10,8,5,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, width, height);
  ctx.font = font(lang, 'heading', lang === 'hi' ? 92 : 104);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const lines = wrap(ctx, text, width * 0.6);
  const lh = (lang === 'hi' ? 92 : 104) * 1.25;
  const top = height / 2 - ((lines.length - 1) * lh) / 2;
  lines.forEach((line, i) => {
    ctx.lineWidth = 10;
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.strokeText(line, 70, top + i * lh);
    ctx.fillStyle = i === lines.length - 1 ? THEME.accent : '#ffffff';
    ctx.fillText(line, 70, top + i * lh);
  });
  await writeFile(out, canvas.toBuffer('image/jpeg', 90));
}
