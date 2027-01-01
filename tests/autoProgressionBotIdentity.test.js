'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _internals } = require('../utils/autoProgression');

const { buildBotIdentity, isBotIdentity, sameMemberIdentity } = _internals;

test('auto-kick identity guard protects both bot PN and LID roster identities', () => {
  const bot = buildBotIdentity({
    user: {
      id: '27833882383:1@s.whatsapp.net',
      lid: '123456789012345:1@lid',
    },
  });

  assert.equal(isBotIdentity('27833882383@s.whatsapp.net', bot), true);
  assert.equal(isBotIdentity('27833882383:7@s.whatsapp.net', bot), true);
  assert.equal(isBotIdentity('123456789012345@lid', bot), true);
  assert.equal(isBotIdentity('123456789012345:2@lid', bot), true);
  assert.equal(isBotIdentity('27800000000@s.whatsapp.net', bot), false);
  // LID digits are identifiers, not phone numbers; don't cross-match them.
  assert.equal(isBotIdentity('123456789012345@s.whatsapp.net', bot), false);
});

test('live roster identity matching tolerates device-suffixed PN and LID JIDs', () => {
  assert.equal(sameMemberIdentity('27812345678:4@s.whatsapp.net', '27812345678@s.whatsapp.net'), true);
  assert.equal(sameMemberIdentity('123456789012345:2@lid', '123456789012345@lid'), true);
  assert.equal(sameMemberIdentity('27812345678@s.whatsapp.net', '27812345679@s.whatsapp.net'), false);
});
