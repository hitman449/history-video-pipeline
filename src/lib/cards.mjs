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

// ---------------------------------------------------------------------------
// Moving-picture building blocks. Every layer is a full-frame canvas that the
// renderer moves, fades and stacks frame by frame.

/** Size of a picture "plate". Bigger than the video so pans and zooms stay sharp. */
export const PLATE = { width: 2560, height: 1440 };

function blankLayer(width, height) {
  const canvas = createCanvas(width, height);
  return { canvas, ctx: canvas.getContext('2d') };
}

function coverDraw(ctx, img, w, h) {
  const scale = Math.max(w / img.width, h / img.height);
  ctx.drawImage(img, (w - img.width * scale) / 2, (h - img.height * scale) / 2, img.width * scale, img.height * scale);
}

/**
 * A picture ready to move. Wide pictures fill the plate. Tall or square ones are
 * shown whole, over a blurred, darkened copy of themselves, so nothing is cropped
 * away and nothing is stretched.
 */
export async function makePlate(imagePath) {
  const { width: W, height: H } = PLATE;
  const img = await loadImage(imagePath);
  const { canvas, ctx } = blankLayer(W, H);
  const aspect = img.width / img.height;
  if (aspect >= 1.45) {
    coverDraw(ctx, img, W, H);
    return canvas;
  }
  ctx.filter = 'blur(40px) brightness(0.45)';
  coverDraw(ctx, img, W * 1.1, H * 1.1);
  ctx.filter = 'none';
  const h = H * 0.9;
  const w = Math.min(h * aspect, W * 0.8);
  const hh = w / aspect;
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 50;
  ctx.drawImage(img, (W - w) / 2, (H - hh) / 2, w, hh);
  ctx.shadowBlur = 0;
  return canvas;
}

/** Background for text cards: a blurred, dark, warm-tinted picture, or the plain gradient. */
export async function makeBackdrop(imagePath) {
  const { width: W, height: H } = PLATE;
  const { canvas, ctx } = blankLayer(W, H);
  background(ctx, W, H);
  if (imagePath) {
    const img = await loadImage(imagePath);
    ctx.filter = 'blur(18px) brightness(0.32) saturate(0.7)';
    coverDraw(ctx, img, W, H);
    ctx.filter = 'none';
    ctx.fillStyle = 'rgba(40,28,10,0.25)';
    ctx.fillRect(0, 0, W, H);
  }
  return canvas;
}

/** Darkened edges, drawn over every frame. */
export function makeVignette(width, height) {
  const { canvas, ctx } = blankLayer(width, height);
  const v = ctx.createRadialGradient(width / 2, height / 2, height * 0.35, width / 2, height / 2, height * 1.0);
  v.addColorStop(0, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,0.55)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, width, height);
  return canvas;
}

/** Place label shown over a picture, bottom left. */
export function labelLayer(label, { lang, width, height }) {
  registerFonts();
  const { canvas, ctx } = blankLayer(width, height);
  ctx.font = font(lang, 'bold', 40);
  const pad = 30;
  const tw = ctx.measureText(label).width;
  const boxH = 78;
  const x = 70;
  const y = 70;
  ctx.fillStyle = 'rgba(13,11,8,0.7)';
  ctx.fillRect(x, y, tw + pad * 2, boxH);
  ctx.fillStyle = THEME.accent;
  ctx.fillRect(x, y, 6, boxH);
  ctx.fillStyle = THEME.ink;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + pad, y + boxH / 2 + 2);
  return canvas;
}

function shadowText(ctx) {
  ctx.shadowColor = 'rgba(0,0,0,0.75)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 3;
}

/**
 * Text for a card scene, split into layers that appear one after another.
 * Returns [{ canvas, delay }] with delay in seconds from the start of the scene.
 */
export function cardLayers(visual, { lang, width, height, chapter }) {
  registerFonts();
  const cx = width / 2;
  const layers = [];
  const add = (delay, draw) => {
    const { canvas, ctx } = blankLayer(width, height);
    shadowText(ctx);
    draw(ctx);
    layers.push({ canvas, delay });
  };

  if (visual.kind === 'timeline') {
    const items = (visual.items ?? []).slice(0, 5);
    const left = 300;
    const right = width - 300;
    const y = height / 2 + 30;
    const step = items.length > 1 ? (right - left) / (items.length - 1) : 0;
    add(0.2, (ctx) => {
      ctx.font = font(lang, 'heading', 64);
      ctx.fillStyle = THEME.ink;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(visual.text || chapter || '', cx, 200);
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(243,234,216,0.45)';
      ctx.fillRect(left, y - 2, right - left, 4);
    });
    items.forEach((it, i) => {
      const x = items.length > 1 ? left + i * step : cx;
      const colW = Math.min(360, step * 0.95 || 600);
      add(0.9 + i * 0.7, (ctx) => {
        ctx.beginPath();
        ctx.arc(x, y, 18, 0, Math.PI * 2);
        ctx.fillStyle = THEME.accent;
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = font(lang, 'bold', 40);
        drawLines(ctx, wrap(ctx, it.when, colW), x, y - 90, 48);
        ctx.font = font(lang, 'body', 34);
        ctx.fillStyle = THEME.ink;
        drawLines(ctx, wrap(ctx, it.what, colW), x, y + 80, 46);
      });
    });
  } else if (visual.kind === 'quote') {
    let blockH = 0;
    add(0.2, (ctx) => {
      ctx.font = font('en', 'heading', 220);
      ctx.fillStyle = THEME.accent;
      ctx.textAlign = 'center';
      ctx.fillText('“', cx, 330);
    });
    add(0.5, (ctx) => {
      blockH = centeredBlock(ctx, visual.text, { lang, role: 'heading', size: 68, maxWidth: width * 0.72, cx, cy: height / 2, color: THEME.ink });
    });
    if (visual.source) {
      add(1.4, (ctx) => {
        ctx.font = font(lang, 'body', 40);
        ctx.fillStyle = THEME.muted;
        ctx.textAlign = 'center';
        ctx.fillText(`— ${visual.source}`, cx, height / 2 + blockH / 2 + 70);
      });
    }
  } else if (visual.kind === 'title') {
    let blockH = 0;
    if (chapter) {
      add(0.2, (ctx) => {
        ctx.font = font(lang, 'bold', 36);
        ctx.fillStyle = THEME.accent;
        ctx.textAlign = 'center';
        ctx.fillText(lang === 'hi' ? chapter : chapter.toUpperCase(), cx, height / 2 - 170);
      });
    }
    add(0.5, (ctx) => {
      blockH = centeredBlock(ctx, visual.text, { lang, role: 'heading', size: 104, maxWidth: width * 0.8, cx, cy: height / 2, color: THEME.ink });
    });
    add(1.1, (ctx) => {
      ctx.shadowBlur = 0;
      rule(ctx, cx, height / 2 + blockH / 2 + 30, 220);
    });
  } else {
    // "fact" cards, and picture scenes whose picture could not be found.
    const text = visual.text || visual.label || visual.query || '';
    if (chapter) {
      add(0.2, (ctx) => {
        ctx.font = font(lang, 'bold', 34);
        ctx.fillStyle = THEME.muted;
        ctx.textAlign = 'center';
        ctx.fillText(chapter, cx, 170);
      });
    }
    add(0.4, (ctx) => {
      ctx.shadowBlur = 0;
      rule(ctx, cx, height / 2 - 170, 120);
    });
    // Facts written as "a · b · c" or "a + b = c" reveal part by part.
    const parts = text.split(/\s+·\s+/);
    if (parts.length > 1 && parts.length <= 4) {
      const size = 76;
      const lh = size * 1.5;
      const top = height / 2 - ((parts.length - 1) * lh) / 2 + 20;
      parts.forEach((p, i) => {
        add(0.7 + i * 0.8, (ctx) => {
          centeredBlock(ctx, p, { lang, role: 'heading', size, maxWidth: width * 0.8, cx, cy: top + i * lh, color: i === 0 ? THEME.accent : THEME.ink });
        });
      });
    } else {
      add(0.7, (ctx) => {
        centeredBlock(ctx, text, { lang, role: 'heading', size: 88, maxWidth: width * 0.78, cx, cy: height / 2, color: THEME.ink });
      });
    }
  }
  return layers;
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
