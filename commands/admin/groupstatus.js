const crypto = require('crypto');
const {
  generateWAMessageContent,
  generateWAMessageFromContent,
  downloadContentFromMessage,
} = require('@whiskeysockets/baileys');
const { PassThrough } = require('stream');
const config = require('../../config');
const { bold, italic, pick, SLANG, voice } = require('../../utils/format');

// fluent-ffmpeg is OPTIONAL here: a hard require used to crash module load
// (the package isn't in package.json), and the bare `ffmpeg(...)` calls in
// toVN()/generateWaveform() then only "worked" because the callers' try/catch
// swallowed the ReferenceError. Guard it: conversion runs when the package is
// present, and the audio-status paths fall back (raw buffer / no waveform)
// cleanly when it isn't.
let ffmpeg = null;
try { ffmpeg = require('fluent-ffmpeg'); } catch (e) { /* not installed — audio status falls back */ }

// Single default color for text statuses (purple)
const PURPLE_COLOR = '#9C27B0';

module.exports = {
  name: 'groupstatus',
  reactions: { received: '📤', generating: '🖼️', done: '📲' },
  aliases: ['togstatus', 'swgc', 'gs', 'gstatus'],
  description: 'Post a replied media or text as a WhatsApp group status (the new Group Status feature).',
  usage: '.groupstatus [caption]  (reply to image/video/audio) OR .groupstatus your text',
  category: 'admin',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,

  async execute(sock, msg, args, extra) {
    const prefix = config.prefix || '.';
    try {
      const from = extra.from;

      // Only inside groups
      if (!extra.isGroup) {
        extra.fail();
        return extra.reply(`❌ *ERROR*\n\nThis only works in groups, ${voice.tag('err')}`);
      }

      const caption = (args.join(' ') || '').trim();

      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const hasQuoted = !!ctxInfo?.quotedMessage;

      // CASE 1: No quoted message -> treat as TEXT group status
      if (!hasQuoted) {
        if (!caption) {
          return extra.reply(
            `📱 GROUP STATUS USAGE\n\n` +
            `• Reply to image/video/audio with:\n` +
            `  \`${prefix}groupstatus [optional caption]\`\n` +
            `• Or send text only:\n` +
            `  \`${prefix}groupstatus Your text here\`\n\n` +
            `💡 Text statuses get a purple background by default`
          );
        }

        await extra.reply(`⏳ POSTING\n\nPosting status...`);

        try {
          await groupStatus(sock, from, {
            text: caption,
            backgroundColor: PURPLE_COLOR,
          });
          return extra.reply(`✅ *SUCCESS*\n\nStatus posted`);
        } catch (e) {
          console.error('groupstatus text error:', e);
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't post the status: ${e.message || e}`);
        }
      }

      // CASE 2: Quoted media -> image/video/audio group status
      const targetMessage = {
        key: {
          remoteJid: from,
          id: ctxInfo.stanzaId,
          participant: ctxInfo.participant,
        },
        message: ctxInfo.quotedMessage,
      };

      const mtype = Object.keys(targetMessage.message)[0] || '';

      const downloadBuf = async () => {
        const qmsg = targetMessage.message;
        if (/image/i.test(mtype))   return await downloadMedia(qmsg, 'image');
        if (/video/i.test(mtype))   return await downloadMedia(qmsg, 'video');
        if (/audio/i.test(mtype))   return await downloadMedia(qmsg, 'audio');
        if (/sticker/i.test(mtype)) return await downloadMedia(qmsg, 'sticker'); // download sticker correctly
        return null;
      };

      // IMAGE (also handles stickers)
      if (/image|sticker/i.test(mtype)) {
        await extra.reply(`⏳ POSTING\n\nPosting the image status...`);
        let buf;
        try {
          buf = await downloadBuf();
        } catch {
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't download image`);
        }
        if (!buf) { extra.fail(); return extra.reply(`❌ *ERROR*\n\nCouldn't download image`); }

        try {
          await groupStatus(sock, from, {
            image: buf,
            caption: caption || '',
          });
          return extra.reply(`✅ *SUCCESS*\n\nImage status is up`);
        } catch (e) {
          console.error('groupstatus image error:', e);
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't post the image status: ${e.message || e}`);
        }
      }

      // VIDEO
      if (/video/i.test(mtype)) {
        await extra.reply(`⏳ POSTING\n\nPosting the video status...`);
        let buf;
        try {
          buf = await downloadBuf();
        } catch {
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't download video`);
        }
        if (!buf) { extra.fail(); return extra.reply(`❌ *ERROR*\n\nCouldn't download video`); }

        try {
          await groupStatus(sock, from, {
            video: buf,
            caption: caption || '',
          });
          return extra.reply(`✅ *SUCCESS*\n\nVideo status is up`);
        } catch (e) {
          console.error('groupstatus video error:', e);
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't post the video status: ${e.message || e}`);
        }
      }

      // AUDIO (voice-style group status)
      if (/audio/i.test(mtype)) {
        await extra.reply(`⏳ POSTING\n\nPosting the audio status...`);
        let buf;
        try {
          buf = await downloadBuf();
        } catch {
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't download audio`);
        }
        if (!buf) { extra.fail(); return extra.reply(`❌ *ERROR*\n\nCouldn't download audio`); }

        let vn;
        try {
          vn = await toVN(buf);
        } catch {
          vn = buf;
        }

        let waveform;
        try {
          waveform = await generateWaveform(buf);
        } catch {
          waveform = undefined;
        }

        try {
          await groupStatus(sock, from, {
            audio: vn,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            waveform,
          });
          return extra.reply(`✅ *SUCCESS*\n\nAudio status is up`);
        } catch (e) {
          console.error('groupstatus audio error:', e);
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nCouldn't post the audio status: ${e.message || e}`);
        }
      }
    } catch (e) {
      console.error('groupstatus error:', e);
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\n${e.message || e}`);
    }
  }
};

// ---- Helpers ----

async function downloadMedia(msg, type) {
  const mediaMsg = msg[`${type}Message`] || msg;
  const stream = await downloadContentFromMessage(mediaMsg, type);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function groupStatus(sock, jid, content) {
  const { backgroundColor } = content;
  delete content.backgroundColor;

  const inside = await generateWAMessageContent(content, {
    upload: sock.waUploadToServer,
    backgroundColor: backgroundColor || PURPLE_COLOR,
  });

  const secret = crypto.randomBytes(32);

  const msg = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: { messageSecret: secret },
      groupStatusMessageV2: {
        message: {
          ...inside,
          messageContextInfo: { messageSecret: secret },
        },
      },
    },
    {}
  );

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  return msg;
}

function toVN(buffer) {
  return new Promise((resolve, reject) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];

    input.end(buffer);

    ffmpeg(input)
      .noVideo()
      .audioCodec('libopus')
      .format('ogg')
      .audioChannels(1)
      .audioFrequency(48000)
      .on('error', reject)
      .on('end', () => resolve(Buffer.concat(chunks)))
      .pipe(output);

    output.on('data', (c) => chunks.push(c));
  });
}

function generateWaveform(buffer, bars = 64) {
  return new Promise((resolve, reject) => {
    const input = new PassThrough();
    input.end(buffer);

    const chunks = [];

    ffmpeg(input)
      .audioChannels(1)
      .audioFrequency(16000)
      .format('s16le')
      .on('error', reject)
      .on('end', () => {
        const raw = Buffer.concat(chunks);
        const samples = raw.length / 2;
        const amps = [];

        for (let i = 0; i < samples; i++) {
          amps.push(Math.abs(raw.readInt16LE(i * 2)) / 32768);
        }

        const size = Math.floor(amps.length / bars);
        if (size === 0) return resolve(undefined);

        const avg = Array.from({ length: bars }, (_, i) =>
          amps
            .slice(i * size, (i + 1) * size)
            .reduce((a, b) => a + b, 0) / size
        );

        const max = Math.max(...avg);
        if (max === 0) return resolve(undefined);

        resolve(
          Buffer.from(
            avg.map((v) => Math.floor((v / max) * 100))
          ).toString('base64')
        );
      })
      .pipe()
      .on('data', (c) => chunks.push(c));
  });
}