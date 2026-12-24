/** Create and send a native WhatsApp sound sticker from a replied-to video. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const webp = require('node-webpmux');
const ffmpegPath = require('ffmpeg-static');
const {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const config = require('../../config');
const {
  getTempDir,
  deleteTempFile,
  registerTempFiles,
  unregisterTempFiles,
} = require('../../utils/tempManager');
const {
  installSoundStickerEncoder,
  registerStickerAudio,
} = require('../../utils/soundStickerWire');
const {
  watermarkStickerBuffer,
  buildAnimatedVideoFilter,
  createWatermarkOverlayBuffer,
  withWatermarkMarker,
} = require('../../utils/stickerWatermark');

const execFileAsync = promisify(execFile);
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_STICKER_BYTES = 900 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;
// A single moderate render is much faster than repeatedly encoding the same
// frames at successively lower quality. Size correction retries this preset
// only when necessary.
const STICKER_ENCODINGS = [
  { fps: 10, quality: 32 },
];

function clipDurationSeconds(sourceSeconds) {
  const duration = Number(sourceSeconds);
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

async function findLargestFittingDuration(maxDuration, fits, iterations = 8) {
  if (await fits(maxDuration)) return maxDuration;
  const minimum = Math.min(0.5, maxDuration);
  if (maxDuration <= minimum || !(await fits(minimum))) return null;

  let low = minimum;
  let high = maxDuration;
  for (let i = 0; i < iterations; i++) {
    const candidate = (low + high) / 2;
    if (await fits(candidate)) low = candidate;
    else high = candidate;
  }
  return low;
}

// Avoid repeatedly rendering every possible duration with a binary search.
// Encoded size is approximately proportional to duration for both animated
// WebP and fixed-bitrate Opus, so make a conservative proportional correction
// and allow a few bounded retries for non-linear/variable-complexity clips.
async function encodeWithinByteLimit(maxDuration, maxBytes, encode, attempts = 4) {
  const minimum = Math.min(0.5, maxDuration);
  let duration = maxDuration;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const output = await encode(duration);
    if (output.length <= maxBytes) return { duration, output };
    if (duration <= minimum) return null;

    const sizeRatio = maxBytes / output.length;
    const scale = Math.min(0.9, sizeRatio * 0.92);
    duration = Math.max(minimum, duration * scale);
  }
  return null;
}

function getQuotedTarget(msg, chatId) {
  const context = msg.message?.extendedTextMessage?.contextInfo;
  if (!context?.quotedMessage) return null;
  return {
    key: {
      remoteJid: chatId,
      id: context.stanzaId,
      participant: context.participant,
    },
    message: context.quotedMessage,
  };
}

function helpfulError(prefix, explanation) {
  return '❌ *ERROR*\n\n' + explanation + '\n\n' +
    '> 💡 *Try:* Reply to a video and send `' + prefix + 'asticker`.\n' +
    '> *Example:* `' + prefix + 'as`';
}

function makeStickerExif() {
  const metadata = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': config.packname || 'KAMI Bot',
    emojis: ['🔊'],
  };
  const json = Buffer.from(JSON.stringify(metadata), 'utf8');
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  header.writeUIntLE(json.length, 14, 4);
  return Buffer.concat([header, json]);
}

async function runFfmpeg(args) {
  await execFileAsync(ffmpegPath, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
}

async function probeDurationSeconds(inputPath) {
  let stderr = '';
  try {
    const result = await execFileAsync(ffmpegPath, ['-hide_banner', '-i', inputPath], {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    stderr = result.stderr || '';
  } catch (error) {
    stderr = error.stderr || '';
  }
  const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) throw new Error('video_duration_unavailable');
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('video_duration_unavailable');
  return seconds;
}

async function makeAnimatedWebp(
  inputPath,
  outputPath,
  maxDuration,
  runFfmpegImpl = runFfmpeg,
  overlayPath = null,
) {
  const encodeAt = async (duration, settings) => {
    const args = ['-y', '-i', inputPath];
    if (overlayPath) args.push('-loop', '1', '-framerate', '30', '-i', overlayPath);
    args.push('-t', String(duration), '-an');
    if (overlayPath) {
      args.push('-filter_complex', buildAnimatedVideoFilter(settings.fps), '-map', '[outv]');
    } else {
      args.push(
        '-vf',
        `scale=512:512:force_original_aspect_ratio=decrease,fps=${settings.fps},pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
      );
    }
    args.push(
      '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0',
      '-pix_fmt', 'yuva420p', '-quality', String(settings.quality),
      '-compression_level', '3', outputPath,
    );
    const renderStartedAt = Date.now();
    await runFfmpegImpl(args);
    console.info(
      `[ASTICKER] WebP render ${duration}s at ${settings.fps}fps/q${settings.quality} ` +
      `took ${Date.now() - renderStartedAt}ms`,
    );
    return fs.readFileSync(outputPath);
  };

  const packSticker = async encoded => {
    const image = new webp.Image();
    await image.load(encoded);
    const metadata = makeStickerExif();
    image.exif = overlayPath ? withWatermarkMarker(metadata) : metadata;
    return image.save(null);
  };

  // Start with the compact setting at the full requested duration. If it is
  // over budget, estimate a shorter duration from the measured output size
  // rather than re-rendering a binary-search series of nearly identical clips.
  const compact = STICKER_ENCODINGS[STICKER_ENCODINGS.length - 1];
  const compactFit = await encodeWithinByteLimit(
    maxDuration,
    MAX_STICKER_BYTES,
    seconds => encodeAt(seconds, compact),
    3,
  );
  if (!compactFit) throw new Error('sticker_over_limit');
  const { duration } = compactFit;

  for (const settings of STICKER_ENCODINGS) {
    const encoded = settings === compact ? compactFit.output : await encodeAt(duration, settings);
    if (encoded.length <= MAX_STICKER_BYTES) {
      return { buffer: await packSticker(encoded), duration };
    }
  }
  throw new Error('sticker_over_limit');
}

async function encodeOpusAudio(inputPath, outputPath, duration, runFfmpegImpl = runFfmpeg) {
  try {
    await runFfmpegImpl([
      '-y', '-i', inputPath,
      '-map', '0:a:0', '-vn', '-t', String(duration),
      '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k',
      '-vbr', 'constrained', '-application', 'voip', '-compression_level', '10',
      '-f', 'ogg', outputPath,
    ]);
  } catch (error) {
    const detail = `${error.message || ''} ${error.stderr || ''}`;
    if (/matches no streams|does not contain any stream|map.*matches no streams/i.test(detail)) {
      throw new Error('video_has_no_audio');
    }
    throw error;
  }

  const audio = fs.readFileSync(outputPath);
  if (!audio.length) throw new Error('audio_over_limit');
  return audio;
}

async function makeOpusAudio(inputPath, outputPath, duration, runFfmpegImpl = runFfmpeg) {
  const audio = await encodeOpusAudio(inputPath, outputPath, duration, runFfmpegImpl);
  if (audio.length > MAX_STICKER_BYTES) throw new Error('audio_over_limit');
  return audio;
}

module.exports = {
  name: 'asticker',
  aliases: ['as', 'soundsticker', 'audiosticker'],
  reactions: { received: '🔊', generating: '🪄', done: '🩵' },
  category: 'general',
  description: 'Turn a replied-to video into a synchronized sound sticker, size-limited',
  usage: '.asticker (reply to a video with audio)',
  noBanner: true,

  async execute(sock, msg, args, extra) {
    const prefix = config.prefix || '.';
    const targetMessage = getQuotedTarget(msg, extra.from);
    if (!targetMessage) {
      extra.fail();
      return extra.reply(helpfulError(prefix, 'You need to reply to a video that has sound.'));
    }

    const video = targetMessage.message?.videoMessage;
    if (!video) {
      extra.fail();
      return extra.reply(helpfulError(prefix, 'That message is not a video.'));
    }
    if (video.fileLength && Number(video.fileLength) > MAX_SOURCE_BYTES) {
      extra.fail();
      return extra.reply(helpfulError(
        prefix,
        `That video is too large (${(Number(video.fileLength) / 1048576).toFixed(1)} MB); the maximum is 50 MB.`,
      ));
    }

    const tempDir = getTempDir();
    const token = `${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
    const inputPath = path.join(tempDir, `sound_sticker_${token}.video`);
    const webpPath = path.join(tempDir, `sound_sticker_${token}.webp`);
    const audioPath = path.join(tempDir, `sound_sticker_${token}.ogg`);
    const overlayPath = path.join(tempDir, `sound_sticker_${token}_watermark.png`);
    let unregister = null;
    let progress = null;
    const ownedTempFiles = [inputPath, webpPath, audioPath, overlayPath];
    registerTempFiles(ownedTempFiles);

    try {
      progress = await extra.reply(`🔊 _making your sound sticker..._`);
      const source = await downloadMediaMessage(
        targetMessage,
        'buffer',
        {},
        { logger: sock.logger, reuploadRequest: sock.updateMediaMessage },
      );
      if (!source) throw new Error('video_download_failed');
      if (source.length > MAX_SOURCE_BYTES) throw new Error('source_over_limit');
      fs.writeFileSync(inputPath, source);
      fs.writeFileSync(overlayPath, await createWatermarkOverlayBuffer());

      const requestedDuration = clipDurationSeconds(video.seconds) || await probeDurationSeconds(inputPath);
      const audioFit = await encodeWithinByteLimit(
        requestedDuration,
        MAX_STICKER_BYTES,
        seconds => encodeOpusAudio(inputPath, audioPath, seconds),
      );
      if (!audioFit) throw new Error('audio_over_limit');

      await extra.edit(progress.key, '🔊 _rendering sticker with KAMI-Bot watermark..._');
      const { buffer: stickerBuffer, duration } = await makeAnimatedWebp(
        inputPath,
        webpPath,
        audioFit.duration,
        runFfmpeg,
        overlayPath,
      );
      const audioBuffer = audioFit.output;
      const watermarkedStickerBuffer = await watermarkStickerBuffer(stickerBuffer, {
        maxBytes: MAX_STICKER_BYTES,
      });

      installSoundStickerEncoder(proto);
      const upload = { upload: sock.waUploadToServer, logger: sock.logger };
      const [stickerMedia, audioMedia] = await Promise.all([
        prepareWAMessageMedia({ sticker: watermarkedStickerBuffer }, upload),
        prepareWAMessageMedia({
          audio: audioBuffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: false,
          seconds: duration,
        }, upload),
      ]);
      const stickerMessage = stickerMedia.stickerMessage;
      const audioMessage = audioMedia.audioMessage;
      if (!stickerMessage || !audioMessage) throw new Error('media_upload_failed');
      // Uploading WebP does not make Baileys mark its StickerMessage animated;
      // WhatsApp needs this flag alongside the embedded AudioMessage.
      stickerMessage.isAnimated = true;

      unregister = registerStickerAudio(stickerMessage, audioMessage);
      const outgoing = generateWAMessageFromContent(
        extra.from,
        { stickerMessage },
        { userJid: sock.user?.id, quoted: msg },
      );
      await sock.relayMessage(extra.from, outgoing.message, { messageId: outgoing.key.id });
      await extra.edit(progress.key, '✅ _sticker sent — tap the 🔊 icon to play audio_');
    } catch (error) {
      console.error('[ASTICKER] Failed to create sound sticker:', error);
      extra.fail();
      let explanation = `Couldn't make that sound sticker: ${error.message || 'unexpected processing error'}.`;
      if (error.message === 'video_has_no_audio') {
        explanation = 'That video has no audio track.';
      } else if (error.message === 'video_duration_unavailable') {
        explanation = 'Could not read the video duration; try a different video.';
      } else if (error.message === 'sticker_over_limit' || error.message === 'audio_over_limit') {
        explanation = 'The sticker or its audio is too large to send; use a shorter video.';
      } else if (error.message === 'source_over_limit') {
        explanation = 'That video is too large; the maximum is 50 MB.';
      } else if (error.message === 'video_download_failed') {
        explanation = 'Could not download that video; try again in a moment.';
      }
      const message = helpfulError(prefix, explanation);
      if (progress?.key) await extra.edit(progress.key, message);
      else await extra.reply(message);
    } finally {
      unregister?.();
      unregisterTempFiles(ownedTempFiles);
      for (const file of ownedTempFiles) deleteTempFile(file);
    }
  },

  _internals: {
    MAX_STICKER_BYTES,
    STICKER_ENCODINGS,
    clipDurationSeconds,
    findLargestFittingDuration,
    encodeWithinByteLimit,
    probeDurationSeconds,
    makeAnimatedWebp,
    encodeOpusAudio,
    makeOpusAudio,
  },
};
