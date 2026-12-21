const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');
const sharp = require('sharp');
const webp = require('node-webpmux');
const ffmpegPath = require('ffmpeg-static');
const config = require('../config');
const {
  createTempFilePath,
  deleteTempFiles,
  registerTempFiles,
} = require('./tempManager');

const execFileAsync = promisify(execFile);
const WATERMARK_VERSION = 1;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;
// Keep retries bounded. The incoming animated WebP is already size-limited;
// re-encoding it at a higher frame rate can balloon the output and waste minutes.
const ENCODINGS = [
  { fps: 6, quality: 40 },
  { fps: 4, quality: 30 },
  { fps: 3, quality: 22 },
];
const EXIF_HEADER = Buffer.from([
  0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
]);
const WATERMARK_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="48">' +
  '<text x="256" y="31" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" ' +
  'font-size="20" font-weight="600" fill="#fff" fill-opacity="0.43" ' +
  'stroke="#000" stroke-opacity="0.28" stroke-width="1.2" paint-order="stroke">KAMI-Bot</text>' +
  '</svg>',
);

function readWatermarkMetadata(exif) {
  if (!Buffer.isBuffer(exif) || exif.length < 22) return {};
  const length = Math.min(exif.readUIntLE(14, 4), exif.length - 22);
  try {
    return JSON.parse(exif.subarray(22, 22 + length).toString('utf8'));
  } catch (_) {
    return {};
  }
}

function hasWatermarkMarker(exif) {
  return readWatermarkMetadata(exif)['kami-bot-watermark-version'] === WATERMARK_VERSION;
}

function withWatermarkMarker(exif) {
  const metadata = readWatermarkMetadata(exif);
  if (!metadata['sticker-pack-id']) metadata['sticker-pack-id'] = crypto.randomBytes(16).toString('hex');
  if (!metadata['sticker-pack-name']) metadata['sticker-pack-name'] = config.packname || 'KAMI Bot';
  if (!Array.isArray(metadata.emojis)) metadata.emojis = ['🤖'];
  metadata['kami-bot-watermark-version'] = WATERMARK_VERSION;

  const header = Buffer.isBuffer(exif) && exif.length >= 22
    ? Buffer.from(exif.subarray(0, 22))
    : Buffer.from(EXIF_HEADER);
  const json = Buffer.from(JSON.stringify(metadata), 'utf8');
  header.writeUIntLE(json.length, 14, 4);
  return Buffer.concat([header, json]);
}

function isStickerBuffer(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array;
}

function buildOverlayFilter(fps) {
  const base = fps ? `[0:v]fps=${fps}[base];` : '';
  const input = fps ? '[base]' : '[0:v]';
  return `${base}${input}[1:v]overlay=(W-w)/2:H-h-8:format=auto:shortest=1[outv]`;
}

async function runFfmpeg(args) {
  await execFileAsync(ffmpegPath, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
}

/** Add a subtle bottom-center brand mark to a static or animated WebP sticker. */
async function watermarkStickerBuffer(sticker, options = {}) {
  if (!isStickerBuffer(sticker)) return sticker;
  const source = Buffer.isBuffer(sticker) ? sticker : Buffer.from(sticker);
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  const image = new webp.Image();
  await image.load(source);
  const originalExif = Buffer.isBuffer(image.exif) ? Buffer.from(image.exif) : null;
  if (hasWatermarkMarker(originalExif)) return source;

  const inputPath = createTempFilePath('kami-watermark-in', 'webp');
  const overlayPath = createTempFilePath('kami-watermark-overlay', 'png');
  const outputPath = createTempFilePath('kami-watermark-out', 'webp');
  const tempFiles = [inputPath, overlayPath, outputPath];
  const runFfmpegImpl = options.runFfmpeg || runFfmpeg;
  registerTempFiles(tempFiles);

  try {
    fs.writeFileSync(inputPath, source);
    fs.writeFileSync(overlayPath, await sharp(WATERMARK_SVG).png().toBuffer());

    for (const settings of ENCODINGS) {
      await runFfmpegImpl([
        '-y', '-i', inputPath,
        '-loop', '1', '-framerate', '30', '-i', overlayPath,
        '-filter_complex', buildOverlayFilter(settings.fps),
        '-map', '[outv]', '-an', '-vsync', '0',
        '-c:v', 'libwebp', '-preset', 'default', '-loop', '0',
        '-pix_fmt', 'yuva420p', '-quality', String(settings.quality),
        '-compression_level', '6', '-f', 'webp', outputPath,
      ]);

      const encoded = fs.readFileSync(outputPath);
      const outputImage = new webp.Image();
      await outputImage.load(encoded);
      outputImage.exif = withWatermarkMarker(originalExif);
      const result = await outputImage.save(null);
      if (result.length <= maxBytes) return result;
    }

    throw new Error('watermarked_sticker_over_limit');
  } finally {
    deleteTempFiles(tempFiles);
  }
}

async function watermarkOutgoingContent(content, watermark = watermarkStickerBuffer) {
  if (!content || !isStickerBuffer(content.sticker)) return content;
  const sticker = await watermark(content.sticker);
  return sticker === content.sticker ? content : { ...content, sticker };
}

module.exports = {
  watermarkStickerBuffer,
  watermarkOutgoingContent,
  isStickerBuffer,
  readWatermarkMetadata,
  hasWatermarkMarker,
  withWatermarkMarker,
  buildOverlayFilter,
  DEFAULT_MAX_BYTES,
  _internals: { ENCODINGS, WATERMARK_SVG, WATERMARK_VERSION },
};
