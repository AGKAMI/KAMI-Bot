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
  // Prefer reducing image quality while preserving motion; only lower FPS when
  // even a compact 6 FPS animation cannot fit the sticker size cap.
  { fps: 6, quality: 24 },
  { fps: 6, quality: 12 },
  { fps: 4, quality: 10 },
  { fps: 3, quality: 8 },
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

function buildAnimatedVideoFilter(fps) {
  return `[0:v]scale=512:512:force_original_aspect_ratio=decrease,fps=${fps},` +
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000[base];' +
    '[base][1:v]overlay=(W-w)/2:H-h-8:format=auto:shortest=1[outv]';
}

async function createWatermarkOverlayBuffer() {
  return sharp(WATERMARK_SVG).png().toBuffer();
}

function fillRect(canvas, width, height, x, y, rectWidth, rectHeight, color) {
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(width, x + rectWidth);
  const bottom = Math.min(height, y + rectHeight);
  for (let row = top; row < bottom; row++) {
    for (let col = left; col < right; col++) {
      const offset = (row * width + col) * 4;
      canvas[offset] = color[0];
      canvas[offset + 1] = color[1];
      canvas[offset + 2] = color[2];
      canvas[offset + 3] = color[3];
    }
  }
}

function replaceRect(canvas, canvasWidth, canvasHeight, patch, patchWidth, patchHeight, x, y) {
  for (let row = 0; row < patchHeight; row++) {
    const destY = y + row;
    if (destY < 0 || destY >= canvasHeight) continue;
    const startX = Math.max(0, -x);
    const endX = Math.min(patchWidth, canvasWidth - x);
    if (endX <= startX) continue;
    const sourceOffset = (row * patchWidth + startX) * 4;
    const targetOffset = (destY * canvasWidth + x + startX) * 4;
    patch.copy(canvas, targetOffset, sourceOffset, sourceOffset + (endX - startX) * 4);
  }
}

async function watermarkAnimatedSticker(image, originalExif, maxBytes) {
  const width = image.width;
  const height = image.height;
  if (!image.frames?.length || width <= 0 || height <= 0) {
    throw new Error('invalid_animated_sticker');
  }

  await webp.Image.initLib();
  const overlayHeight = Math.max(1, Math.min(height, Math.round(width * 48 / 512)));
  const overlay = await sharp(WATERMARK_SVG)
    .resize(width, overlayHeight)
    .png()
    .toBuffer();
  const overlayTop = Math.max(0, height - overlayHeight - Math.min(8, height - overlayHeight));
  // Sticker canvases must stay transparent; carrying an animation's opaque
  // background color into the reconstructed full-canvas frames creates bars.
  const background = [0, 0, 0, 0];

  for (const settings of ENCODINGS) {
    const canvas = Buffer.alloc(width * height * 4);
    for (let offset = 0; offset < canvas.length; offset += 4) {
      canvas[offset] = background[0];
      canvas[offset + 1] = background[1];
      canvas[offset + 2] = background[2];
      canvas[offset + 3] = background[3];
    }

    const outputFrames = [];
    let previousFrame = null;
    let elapsedMs = 0;
    let nextOutputMs = 0;
    let skippedDuration = 0;

    for (let index = 0; index < image.frames.length; index++) {
      if (previousFrame?.dispose) {
        fillRect(
          canvas, width, height,
          previousFrame.x, previousFrame.y,
          previousFrame.width, previousFrame.height,
          background,
        );
      }

      const frame = image.frames[index];
      const patch = Buffer.from(await image.getFrameData(index));
      if (frame.blend) {
        const composited = await sharp(canvas, {
          raw: { width, height, channels: 4 },
        }).composite([{
          input: patch,
          raw: { width: frame.width, height: frame.height, channels: 4 },
          left: frame.x,
          top: frame.y,
          blend: 'over',
        }]).raw().toBuffer();
        composited.copy(canvas);
      } else {
        replaceRect(
          canvas, width, height, patch,
          frame.width, frame.height, frame.x, frame.y,
        );
      }

      const delay = Math.max(1, Number(frame.delay) || 100);
      const keepFrame = index === 0 || elapsedMs >= nextOutputMs || index === image.frames.length - 1;
      if (keepFrame) {
        if (outputFrames.length && skippedDuration) {
          outputFrames[outputFrames.length - 1].delay += skippedDuration;
        }
        const stamped = await sharp(canvas, {
          raw: { width, height, channels: 4 },
        }).composite([{
          input: overlay,
          left: 0,
          top: overlayTop,
        }]).raw().toBuffer();
        const encodedFrame = await sharp(stamped, {
          raw: { width, height, channels: 4 },
        }).webp({ quality: settings.quality, effort: 3 }).toBuffer();
        outputFrames.push(await webp.Image.generateFrame({
          buffer: encodedFrame,
          x: 0,
          y: 0,
          delay,
          blend: false,
          dispose: false,
        }));
        skippedDuration = 0;
        nextOutputMs = elapsedMs + 1000 / settings.fps;
      } else {
        skippedDuration += delay;
      }
      elapsedMs += delay;
      previousFrame = frame;
    }

    if (skippedDuration && outputFrames.length) {
      outputFrames[outputFrames.length - 1].delay += skippedDuration;
    }

    const outputImage = await webp.Image.getEmptyImage(true);
    outputImage.convertToAnim();
    outputImage.anim.bgColor = background;
    outputImage.anim.loops = image.anim?.loops ?? 0;
    outputImage.anim.frames = outputFrames;
    outputImage.exif = withWatermarkMarker(originalExif);
    if (image.iccp) outputImage.iccp = image.iccp;
    if (image.xmp) outputImage.xmp = image.xmp;
    const encoded = await outputImage.save(null, {
      frames: outputFrames,
      width,
      height,
      bgColor: background,
      loops: image.anim?.loops ?? 0,
      exif: true,
      iccp: !!image.iccp,
      xmp: !!image.xmp,
    });
    if (encoded.length <= maxBytes) return encoded;
  }

  throw new Error('watermarked_sticker_over_limit');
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
  if (image.hasAnim) return watermarkAnimatedSticker(image, originalExif, maxBytes);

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
  buildAnimatedVideoFilter,
  createWatermarkOverlayBuffer,
  DEFAULT_MAX_BYTES,
  _internals: { ENCODINGS, WATERMARK_SVG, WATERMARK_VERSION },
};
