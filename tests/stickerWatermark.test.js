const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const WebP = require('node-webpmux');
const {
  watermarkStickerBuffer,
  watermarkOutgoingContent,
  isStickerBuffer,
  readWatermarkMetadata,
  hasWatermarkMarker,
  withWatermarkMarker,
  buildOverlayFilter,
  _internals,
} = require('../utils/stickerWatermark');

test('watermark EXIF marker preserves pack metadata and is detectable', () => {
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const json = Buffer.from(JSON.stringify({ 'sticker-pack-name': 'Original pack', emojis: ['✨'] }));
  header.writeUIntLE(json.length, 14, 4);
  const marked = withWatermarkMarker(Buffer.concat([header, json]));
  const metadata = readWatermarkMetadata(marked);

  assert.equal(metadata['sticker-pack-name'], 'Original pack');
  assert.deepEqual(metadata.emojis, ['✨']);
  assert.equal(hasWatermarkMarker(marked), true);
});

test('watermark filter preserves 6 FPS while reducing quality before frame rate', () => {
  assert.match(buildOverlayFilter(null), /overlay=\(W-w\)\/2:H-h-8/);
  assert.match(buildOverlayFilter(8), /fps=8/);
  assert.deepEqual(_internals.ENCODINGS.map(({ fps }) => fps), [6, 6, 4, 3]);
  assert.deepEqual(_internals.ENCODINGS.map(({ quality }) => quality), [24, 12, 10, 8]);
  assert.match(_internals.WATERMARK_SVG.toString(), /KAMI-Bot/);
  assert.match(_internals.WATERMARK_SVG.toString(), /fill-opacity="0\.43"/);
});

test('outgoing content only watermarks sticker payloads', async () => {
  const sticker = Buffer.from('webp');
  const watermark = async input => Buffer.concat([input, Buffer.from('-marked')]);
  const stickerContent = { sticker, quoted: { key: 'x' } };
  const imageContent = { image: sticker, caption: 'not a sticker' };

  const result = await watermarkOutgoingContent(stickerContent, watermark);
  assert.deepEqual(result.sticker, Buffer.from('webp-marked'));
  assert.equal(result.quoted, stickerContent.quoted);
  assert.equal(await watermarkOutgoingContent(imageContent, watermark), imageContent);
});

test('watermarkStickerBuffer watermarks binary stickers once and skips marked stickers', async () => {
  const source = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 40, g: 80, b: 120, alpha: 1 } },
  }).webp().toBuffer();
  let calls = 0;
  const mockFfmpeg = async args => {
    calls++;
    assert.ok(args.includes('-filter_complex'));
    const firstInput = args[args.indexOf('-i') + 1];
    const outputPath = args[args.length - 1];
    assert.ok(args.includes('-map'));
    assert.ok(args.includes('libwebp'));
    require('node:fs').copyFileSync(firstInput, outputPath);
  };

  assert.equal(isStickerBuffer(source), true);
  const result = await watermarkStickerBuffer(source, { runFfmpeg: mockFfmpeg });
  assert.ok(Buffer.isBuffer(result));
  assert.notDeepEqual(result, source);
  assert.equal(calls, 1);

  const resultImage = new (require('node-webpmux').Image)();
  await resultImage.load(result);
  assert.equal(hasWatermarkMarker(resultImage.exif), true);
  assert.equal(readWatermarkMetadata(resultImage.exif)['sticker-pack-name'], 'KAMI Bot');

  const repeated = await watermarkStickerBuffer(result, {
    runFfmpeg: async () => { throw new Error('should skip an already watermarked sticker'); },
  });
  assert.deepEqual(repeated, result);
  assert.equal(isStickerBuffer(new Uint8Array(source)), true);
  assert.equal(isStickerBuffer('not-a-buffer'), false);
});

test('animated stickers are watermarked framewise without sending animated WebP through FFmpeg', async () => {
  const firstFrame = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
  }).webp().toBuffer();
  const secondFrame = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 40, g: 80, b: 220, alpha: 1 } },
  }).webp().toBuffer();
  const frames = await Promise.all([
    WebP.Image.generateFrame({ buffer: firstFrame, x: 16, y: 16, delay: 120, blend: false, dispose: false }),
    WebP.Image.generateFrame({ buffer: secondFrame, x: 16, y: 16, delay: 120, blend: false, dispose: false }),
  ]);
  const animation = await WebP.Image.save(null, {
    frames,
    width: 512,
    height: 512,
    bgColor: [0, 0, 0, 0],
    loops: 0,
  });

  const result = await watermarkStickerBuffer(animation, {
    runFfmpeg: async () => { throw new Error('animated WebP must not be passed to FFmpeg'); },
  });
  const outputImage = new WebP.Image();
  await outputImage.load(result);

  assert.equal(outputImage.hasAnim, true);
  assert.equal(outputImage.frames.length, 2);
  assert.ok(outputImage.frames.every(frame => frame.width === 512 && frame.height === 512));
  assert.deepEqual(outputImage.frames.map(frame => frame.delay), [120, 120]);
  assert.equal(hasWatermarkMarker(outputImage.exif), true);
  const stampedFrame = await outputImage.getFrameData(0);
  let visibleOverlayPixels = 0;
  for (let y = 456; y < 504; y++) {
    for (let x = 0; x < 512; x++) {
      if (stampedFrame[(y * 512 + x) * 4 + 3] > 0) visibleOverlayPixels++;
    }
  }
  assert.ok(visibleOverlayPixels > 0, 'the bottom watermark should be rendered into animation frames');
});
