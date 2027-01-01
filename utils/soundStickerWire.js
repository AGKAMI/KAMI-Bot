/**
 * Minimal, scoped encoder bridge for WhatsApp's reverse-engineered sound
 * sticker wire format. Only stickers explicitly registered with an audio
 * attachment are rewritten; all other Baileys message encoding is untouched.
 *
 * Wire shape: Message field 134 -> { message: Message { stickerMessage } },
 * with StickerMessage field 24 = 0 and field 26 = AudioMessage.
 */

const audioByStickerHash = new Map();
const installedMessageTypes = new WeakMap();

function encodeVarint(value) {
  let n = BigInt(value);
  const out = [];
  while (n > 0x7fn) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function lengthDelimitedField(fieldNumber, payload) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([
    encodeVarint((BigInt(fieldNumber) << 3n) | 2n),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

function varintField(fieldNumber, value) {
  return Buffer.concat([
    encodeVarint(BigInt(fieldNumber) << 3n),
    encodeVarint(value),
  ]);
}

function bytesFor(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(value || []);
}

function stickerHash(stickerMessage) {
  const hash = bytesFor(stickerMessage?.fileSha256);
  return hash.length ? hash.toString('base64') : '';
}

function appendRaw(writer, bytes) {
  if (!writer || typeof writer._push !== 'function') {
    throw new Error('Baileys protobuf writer does not support raw message bytes');
  }
  const raw = Buffer.from(bytes);
  // protobufjs Writer operations receive (value, buffer, offset).
  writer._push((value, buffer, offset) => buffer.set(value, offset), raw.length, raw);
  return writer;
}

function buildSoundStickerEnvelope(otherMessageBytes, stickerBytes, audioMessageBytes) {
  const soundSticker = Buffer.concat([
    stickerBytes,
    varintField(24, 0),
    lengthDelimitedField(26, audioMessageBytes),
  ]);
  const nestedMessage = Buffer.concat([
    otherMessageBytes,
    lengthDelimitedField(26, soundSticker),
  ]);
  const futureProofMessage = lengthDelimitedField(1, nestedMessage);
  return lengthDelimitedField(134, futureProofMessage);
}

function registerStickerAudio(stickerMessage, audioMessage, ttlMs = 30000) {
  const key = stickerHash(stickerMessage);
  if (!key) throw new Error('Uploaded sticker is missing its SHA-256 hash');
  const entry = { audioMessage, expiresAt: Date.now() + ttlMs };
  audioByStickerHash.set(key, entry);
  const timer = setTimeout(() => {
    if (audioByStickerHash.get(key) === entry) audioByStickerHash.delete(key);
  }, ttlMs);
  timer.unref?.();

  return () => {
    clearTimeout(timer);
    if (audioByStickerHash.get(key) === entry) audioByStickerHash.delete(key);
  };
}

function installSoundStickerEncoder(proto) {
  const Message = proto?.Message;
  if (!Message?.encode || !Message?.StickerMessage?.encode || !Message?.AudioMessage?.encode) {
    throw new Error('Baileys WAProto message encoders are unavailable');
  }
  if (installedMessageTypes.has(Message)) return;

  const originalEncode = Message.encode;
  installedMessageTypes.set(Message, originalEncode);

  Message.encode = function encodeWithSoundSticker(message, writer) {
    const stickerMessage = message?.stickerMessage;
    const key = stickerHash(stickerMessage);
    const entry = key && audioByStickerHash.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      if (entry) audioByStickerHash.delete(key);
      return originalEncode.call(this, message, writer);
    }

    // Encode all the normal message fields other than stickerMessage. They
    // belong inside the FutureProof wrapper along with the sticker.
    const otherFields = { ...message };
    delete otherFields.stickerMessage;
    const otherBytes = originalEncode.call(this, otherFields).finish();
    const stickerBytes = Message.StickerMessage.encode(stickerMessage).finish();
    const audioBytes = Message.AudioMessage.encode(entry.audioMessage).finish();
    const envelope = buildSoundStickerEnvelope(otherBytes, stickerBytes, audioBytes);

    const output = writer || originalEncode.call(this, {});
    return appendRaw(output, envelope);
  };
}

module.exports = {
  encodeVarint,
  lengthDelimitedField,
  varintField,
  buildSoundStickerEnvelope,
  registerStickerAudio,
  installSoundStickerEncoder,
  _audioByStickerHash: audioByStickerHash,
};
