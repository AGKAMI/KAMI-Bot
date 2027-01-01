const test = require('node:test');
const assert = require('node:assert/strict');
const { proto } = require('@whiskeysockets/baileys');
const {
  encodeVarint,
  lengthDelimitedField,
  varintField,
  buildSoundStickerEnvelope,
  registerStickerAudio,
  installSoundStickerEncoder,
} = require('../utils/soundStickerWire');

function readVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  let cursor = offset;
  while (cursor < buffer.length) {
    const byte = buffer[cursor++];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value: Number(value), offset: cursor };
    shift += 7n;
  }
  throw new Error('unterminated varint');
}

function fields(buffer) {
  const out = [];
  let offset = 0;
  while (offset < buffer.length) {
    const key = readVarint(buffer, offset);
    offset = key.offset;
    const number = key.value >>> 3;
    const wire = key.value & 7;
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      offset = value.offset;
      out.push({ number, wire, value: value.value });
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      offset = length.offset;
      const value = buffer.subarray(offset, offset + length.value);
      offset += length.value;
      out.push({ number, wire, value });
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

test('Baileys encodes the StickerMessage animated flag', () => {
  const stickerFields = fields(proto.Message.StickerMessage.encode({ isAnimated: true }).finish());
  assert.deepEqual(stickerFields.find(field => field.number === 13), {
    number: 13,
    wire: 0,
    value: 1,
  });
});

test('varint and protobuf field helpers encode field numbers above 127', () => {
  assert.deepEqual(encodeVarint(134), Buffer.from([0x86, 0x01]));
  assert.deepEqual(varintField(24, 0), Buffer.from([0xc0, 0x01, 0x00]));
});

function makeWriter() {
  const chunks = [];
  return {
    _push(write, length, value) {
      const target = Buffer.alloc(length);
      write(value, target, 0);
      chunks.push(target);
      return this;
    },
    finish() { return Buffer.concat(chunks); },
  };
}

test('patched encoder appends the raw wrapper through protobufjs Writer._push', () => {
  const Message = {
    encode(message, writer) {
      const output = writer || makeWriter();
      if (message.context) {
        const bytes = Buffer.from([0x08, 0x01]);
        output._push((value, target, offset) => target.set(value, offset), bytes.length, bytes);
      }
      return output;
    },
    StickerMessage: { encode: () => ({ finish: () => Buffer.from([0x0a, 0x01, 0x77]) }) },
    AudioMessage: { encode: () => ({ finish: () => Buffer.from([0x0a, 0x01, 0x6f]) }) },
  };
  const stickerMessage = { fileSha256: Buffer.from('hash') };
  const audioMessage = {};
  const unregister = registerStickerAudio(stickerMessage, audioMessage);
  try {
    installSoundStickerEncoder({ Message });
    const writer = makeWriter();
    const encoded = Message.encode({ context: true, stickerMessage }, writer).finish();
    const outer = fields(encoded);
    assert.equal(outer[0].number, 134);
    const wrapped = fields(outer[0].value);
    assert.equal(wrapped[0].number, 1);
    const inner = fields(wrapped[0].value);
    assert.deepEqual(inner.map(field => field.number), [1, 26]);
  } finally {
    unregister();
  }
});

test('sound sticker patch emits a valid envelope with the real Baileys protobuf Writer', () => {
  const hash = Buffer.alloc(32, 7);
  const stickerMessage = proto.Message.StickerMessage.fromObject({
    fileSha256: hash,
    mimetype: 'image/webp',
    isAnimated: true,
  });
  const audioMessage = proto.Message.AudioMessage.fromObject({
    url: 'https://media.example.invalid/audio',
    mimetype: 'audio/ogg; codecs=opus',
    fileSha256: hash,
    fileEncSha256: hash,
    mediaKey: hash,
    fileLength: 123,
    seconds: 5,
    directPath: '/audio',
    mediaKeyTimestamp: 1,
  });
  const originalEncode = proto.Message.encode;
  const unregister = registerStickerAudio(stickerMessage, audioMessage);

  try {
    installSoundStickerEncoder(proto);
    const encoded = proto.Message.encode({ stickerMessage }).finish();
    const outer = fields(encoded);
    assert.equal(outer[0].number, 134);
    const wrapped = fields(outer[0].value);
    assert.equal(wrapped[0].number, 1);
    const inner = fields(wrapped[0].value);
    const stickerField = inner.find(field => field.number === 26 && field.wire === 2);
    assert.ok(stickerField);
    const stickerFields = fields(stickerField.value);
    assert.deepEqual(stickerFields.find(field => field.number === 13), {
      number: 13,
      wire: 0,
      value: 1,
    });
    assert.deepEqual(stickerFields.find(field => field.number === 24), {
      number: 24,
      wire: 0,
      value: 0,
    });
    const audioField = stickerFields.find(field => field.number === 26 && field.wire === 2);
    assert.ok(audioField);
    const audioFields = fields(audioField.value);
    assert.equal(audioFields.find(field => field.number === 2).value.toString(), 'audio/ogg; codecs=opus');
  } finally {
    unregister();
    proto.Message.encode = originalEncode;
  }
});

test('sound sticker envelope is 134 -> 1 -> sticker 26, with audio at sticker field 26', () => {
  const otherField = lengthDelimitedField(35, Buffer.from('ctx'));
  const sticker = lengthDelimitedField(1, Buffer.from('webp'));
  const audio = lengthDelimitedField(1, Buffer.from('opus'));
  const envelope = buildSoundStickerEnvelope(otherField, sticker, audio);

  const wrapper = fields(envelope);
  assert.equal(wrapper.length, 1);
  assert.equal(wrapper[0].number, 134);
  const wrappedMessage = fields(wrapper[0].value);
  assert.equal(wrappedMessage.length, 1);
  assert.equal(wrappedMessage[0].number, 1);

  const inner = fields(wrappedMessage[0].value);
  assert.equal(inner[0].number, 35, 'normal message context remains inside the wrapper');
  const stickerField = inner.find(field => field.number === 26 && field.wire === 2);
  assert.ok(stickerField);
  const stickerFields = fields(stickerField.value);
  assert.deepEqual(stickerFields.slice(0, 1).map(f => [f.number, f.value.toString()]), [[1, 'webp']]);
  assert.deepEqual(stickerFields[1], { number: 24, wire: 0, value: 0 });
  assert.equal(stickerFields[2].number, 26);
  assert.deepEqual(fields(stickerFields[2].value).map(f => [f.number, f.value.toString()]), [[1, 'opus']]);
});
