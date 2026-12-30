import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import sharp from "sharp";

const SIZE = 512;
const PADDING = 28;
const MAX_WIDTH = SIZE - PADDING * 2;
const MAX_HEIGHT = SIZE - PADDING * 2;

const BG_COLOR = "#FFFFFF";
const TEXT_COLOR = "#000000";

const MAX_FONT_SIZE = 110;
const MIN_FONT_SIZE = 24;
const FONT_STEP = 2;
const LINE_HEIGHT_RATIO = 1.05;
const FALLBACK_SCALE_X = 0.8;

const __dirname = dirname(fileURLToPath(import.meta.url));
const CUSTOM_FONT_PATH = join(__dirname, "fonts", "arialnarrow.ttf");
const CUSTOM_FONT_FAMILY = "ArialNarrow";
const FALLBACK_FONT_FAMILY = "Arial, Liberation Sans, sans-serif";

let useCustomFont = false;
if (existsSync(CUSTOM_FONT_PATH)) {
  try {
    useCustomFont = GlobalFonts.registerFromPath(
      CUSTOM_FONT_PATH,
      CUSTOM_FONT_FAMILY
    );
  } catch {
    useCustomFont = false;
  }
}

const FONT_FAMILY = useCustomFont
  ? `"${CUSTOM_FONT_FAMILY}", ${FALLBACK_FONT_FAMILY}`
  : FALLBACK_FONT_FAMILY;
const SCALE_X = useCustomFont ? 1 : FALLBACK_SCALE_X;

function breakLongWord(ctx, word, maxWidth) {
  const chunks = [];
  let current = "";
  for (const char of word) {
    const candidate = current + char;
    if (current && ctx.measureText(candidate).width > maxWidth) {
      chunks.push(current);
      current = char;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function wrapText(ctx, text, maxWidth, allowCharBreak = false) {
  const paragraphs = text.split(/\r?\n/);
  const lines = [];
  const spaceWidth = ctx.measureText(" ").width;
  let fits = true;

  for (const paragraph of paragraphs) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push({ words: [""], isLast: true });
      continue;
    }

    let currentWords = [];
    let currentWidth = 0;

    for (const rawWord of words) {
      const rawWidth = ctx.measureText(rawWord).width;
      const parts =
        rawWidth > maxWidth
          ? allowCharBreak
            ? breakLongWord(ctx, rawWord, maxWidth)
            : ((fits = false), [rawWord])
          : [rawWord];

      for (const word of parts) {
        const wordWidth = ctx.measureText(word).width;
        if (currentWords.length === 0) {
          currentWords = [word];
          currentWidth = wordWidth;
        } else if (currentWidth + spaceWidth + wordWidth <= maxWidth) {
          currentWords.push(word);
          currentWidth += spaceWidth + wordWidth;
        } else {
          lines.push({ words: currentWords, isLast: false });
          currentWords = [word];
          currentWidth = wordWidth;
        }
      }
    }

    if (currentWords.length > 0) {
      lines.push({ words: currentWords, isLast: true });
    }
  }

  return { lines, fits };
}

function fitTextLayout(ctx, text, scaledMaxWidth) {
  for (let fontSize = MAX_FONT_SIZE; fontSize >= MIN_FONT_SIZE; fontSize -= FONT_STEP) {
    ctx.font = `${fontSize}px ${FONT_FAMILY}`;
    const lineHeight = fontSize * LINE_HEIGHT_RATIO;
    const { lines, fits } = wrapText(ctx, text, scaledMaxWidth, false);
    if (fits && lines.length * lineHeight <= MAX_HEIGHT) {
      return { fontSize, lineHeight, lines };
    }
  }

  const fontSize = MIN_FONT_SIZE;
  ctx.font = `${fontSize}px ${FONT_FAMILY}`;
  const lineHeight = fontSize * LINE_HEIGHT_RATIO;
  const { lines } = wrapText(ctx, text, scaledMaxWidth, true);
  return { fontSize, lineHeight, lines };
}

export async function generateBrat(rawText) {
  const text = String(rawText ?? "").trim().toLowerCase();
  if (!text) {
    throw new Error("Teks brat tidak boleh kosong.");
  }

  const canvas = createCanvas(SIZE, SIZE);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, SIZE, SIZE);

  ctx.save();
  if (!useCustomFont) {
    ctx.scale(SCALE_X, 1);
  }

  const scaledMaxWidth = MAX_WIDTH / SCALE_X;
  const startX = PADDING / SCALE_X;
  const { fontSize, lineHeight, lines } = fitTextLayout(ctx, text, scaledMaxWidth);

  ctx.font = `${fontSize}px ${FONT_FAMILY}`;
  ctx.fillStyle = TEXT_COLOR;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  const startY = PADDING;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const y = startY + i * lineHeight + lineHeight / 2;

    if (!line.isLast && line.words.length > 1) {
      const wordWidths = line.words.map((w) => ctx.measureText(w).width);
      const totalWordsWidth = wordWidths.reduce((sum, w) => sum + w, 0);
      const gap = (scaledMaxWidth - totalWordsWidth) / (line.words.length - 1);

      let x = startX;
      for (let j = 0; j < line.words.length; j++) {
        ctx.fillText(line.words[j], x, y);
        x += wordWidths[j] + gap;
      }
    } else {
      ctx.fillText(line.words.join(" "), startX, y);
    }
  }

  ctx.restore();

  const pngBuffer = canvas.toBuffer("image/png");
  return sharp(pngBuffer).blur(1.35).webp({ quality: 85 }).toBuffer();
}
