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
const { getTempDir, deleteTempFile } = require('../../utils/tempManager');
const {
  installSoundStickerEncoder,
  registerStickerAudio,
} = require('../../utils/soundStickerWire');

const execFileAsync = promisify(execFile);
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_STICKER_BYTES = 900 * 1024;
const MAX_CLIP_SECONDS = 5;
const FFMPEG_TIMEOUT_MS = 60_000;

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

async function makeAnimatedWebp(inputPath, outputPath) {
  const encodes = [
    { fps: 15, quality: 60 },
    { fps: 12, quality: 45 },
    { fps: 10, quality: 32 },
  ];

  for (const settings of encodes) {
    await runFfmpeg([
      '-y', '-i', inputPath, '-t', String(MAX_CLIP_SECONDS),
      '-an', '-vf',
      `scale=512:512:force_original_aspect_ratio=decrease,fps=${settings.fps},pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
      '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0',
      '-pix_fmt', 'yuva420p', '-quality', String(settings.quality),
      '-compression_level', '6', outputPath,
    ]);

    const encoded = fs.readFileSync(outputPath);
    if (encoded.length <= MAX_STICKER_BYTES) {
      const image = new webp.Image();
      await image.load(encoded);
      image.exif = makeStickerExif();
      return image.save(null);
    }
  }
  throw new Error('sticker_over_limit');
}

async function makeOpusAudio(inputPath, outputPath) {
  try {
    await runFfmpeg([
      '-y', '-i', inputPath,
      '-map', '0:a:0', '-vn', '-t', String(MAX_CLIP_SECONDS),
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
  if (!audio.length || audio.length > MAX_STICKER_BYTES) throw new Error('audio_over_limit');
  return audio;
}

module.exports = {
  name: 'asticker',
  aliases: ['as', 'soundsticker', 'audiosticker'],
  reactions: { received: '🔊', generating: '🪄', done: '🩵' },
  category: 'general',
  description: 'Turn a replied-to video into a sound sticker',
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
    let unregister = null;
    let progress = null;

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

      const [stickerBuffer, audioBuffer] = await Promise.all([
        makeAnimatedWebp(inputPath, webpPath),
        makeOpusAudio(inputPath, audioPath),
      ]);

      installSoundStickerEncoder(proto);
      const upload = { upload: sock.waUploadToServer, logger: sock.logger };
      const [stickerMedia, audioMedia] = await Promise.all([
        prepareWAMessageMedia({ sticker: stickerBuffer }, upload),
        prepareWAMessageMedia({
          audio: audioBuffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: false,
          seconds: Math.min(Number(video.seconds) || MAX_CLIP_SECONDS, MAX_CLIP_SECONDS),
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
      for (const file of [inputPath, webpPath, audioPath]) deleteTempFile(file);
    }
  },
};
