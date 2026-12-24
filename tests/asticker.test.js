const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const WebP = require('node-webpmux');
const { _internals } = require('../commands/general/asticker');
const {
  hasWatermarkMarker,
  readWatermarkMetadata,
  buildAnimatedVideoFilter,
  watermarkStickerBuffer,
} = require('../utils/stickerWatermark');

test('sound sticker duration follows the source without a fixed seconds ceiling', () => {
  assert.equal(_internals.clipDurationSeconds(4), 4);
  assert.equal(_internals.clipDurationSeconds(15), 15);
  assert.equal(_internals.clipDurationSeconds(61), 61);
  assert.equal(_internals.clipDurationSeconds(undefined), null);
  assert.equal(_internals.clipDurationSeconds(0), null);
});

test('size fallback finds the longest duration that fits', async () => {
  let probes = 0;
  const duration = await _internals.findLargestFittingDuration(
    15,
    async seconds => {
      probes++;
      return seconds <= 8.75;
    },
    6,
  );

  assert.ok(duration <= 8.75);
  assert.ok(duration >= 8.5);
  assert.ok(probes <= 8);
});

test('duration search keeps the requested duration when it already fits', async () => {
  const duration = await _internals.findLargestFittingDuration(61, async () => true);
  assert.equal(duration, 61);
});

test('size fitting uses a bounded proportional retry instead of many duration renders', async () => {
  let renders = 0;
  const fit = await _internals.encodeWithinByteLimit(15, 900, async seconds => {
    renders++;
    return Buffer.alloc(Math.ceil(seconds * 100));
  });

  assert.ok(fit);
  assert.ok(fit.duration < 15);
  assert.ok(fit.output.length <= 900);
  assert.ok(renders <= 2);
});

test('size fitting renders a clip only once when the requested duration fits', async () => {
  let renders = 0;
  const fit = await _internals.encodeWithinByteLimit(5, 900, async seconds => {
    renders++;
    return Buffer.alloc(Math.ceil(seconds * 100));
  });

  assert.equal(fit.duration, 5);
  assert.equal(renders, 1);
});

test('size-based duration search can exceed one minute when the encoded output fits', async () => {
  const duration = await _internals.findLargestFittingDuration(
    180,
    async seconds => seconds * 4000 <= _internals.MAX_STICKER_BYTES,
  );
  assert.ok(duration > 60);
  assert.ok(duration * 4000 <= _internals.MAX_STICKER_BYTES);
});

test('Opus encoding uses the selected synchronized clip duration', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asticker-test-'));
  const outputPath = path.join(tempDir, 'audio.ogg');
  let ffmpegArgs;
  try {
    const output = await _internals.makeOpusAudio('input-video', outputPath, 8.5, async args => {
      ffmpegArgs = args;
      fs.writeFileSync(outputPath, Buffer.from('mock opus data'));
    });
    assert.deepEqual(output, Buffer.from('mock opus data'));
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-t') + 1], '8.5');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('sound sticker watermark is rendered from video input and output is marked to skip re-encoding', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asticker-watermark-test-'));
  const outputPath = path.join(tempDir, 'sticker.webp');
  const overlayPath = path.join(tempDir, 'overlay.png');
  const imageBuffer = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 80, g: 120, b: 160, alpha: 1 } },
  }).webp().toBuffer();
  const frame = await WebP.Image.generateFrame({ buffer: imageBuffer, delay: 120, blend: false, dispose: false });
  const animatedInput = await WebP.Image.save(null, {
    frames: [frame], width: 16, height: 16, bgColor: [0, 0, 0, 0], loops: 0,
  });
  let ffmpegArgs;
  let ffmpegRuns = 0;

  try {
    const result = await _internals.makeAnimatedWebp(
      'source-video',
      outputPath,
      1,
      async args => {
        ffmpegRuns++;
        ffmpegArgs = args;
        fs.writeFileSync(args.at(-1), animatedInput);
      },
      overlayPath,
    );
    const outputImage = new WebP.Image();
    await outputImage.load(result.buffer);

    assert.equal(ffmpegRuns, 1, 'a fitting sticker should require one WebP render');
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-compression_level') + 1], '3');
    assert.ok(ffmpegArgs.includes('-filter_complex'));
    const filter = ffmpegArgs[ffmpegArgs.indexOf('-filter_complex') + 1];
    assert.match(filter, /color=#00000000/);
    assert.match(filter, /overlay=/);
    assert.equal(filter, buildAnimatedVideoFilter(10));
    assert.equal(outputImage.hasAnim, true);
    assert.equal(hasWatermarkMarker(outputImage.exif), true);
    assert.deepEqual(readWatermarkMetadata(outputImage.exif).emojis, ['🔊']);
    assert.deepEqual(await watermarkStickerBuffer(result.buffer, {
      runFfmpeg: async () => { throw new Error('marked sound sticker must not be re-encoded'); },
    }), result.buffer);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
