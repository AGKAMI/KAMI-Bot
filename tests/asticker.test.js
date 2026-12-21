const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _internals } = require('../commands/general/asticker');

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
