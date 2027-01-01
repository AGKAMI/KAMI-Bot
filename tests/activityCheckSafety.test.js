'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const database = require('../database');
const { _internals } = require('../utils/autoProgression');
const { inactiveFromActivity } = _internals;

const STATS = path.join(__dirname, '..', 'database', 'groupStats.json');
const snapshot = fs.existsSync(STATS) ? fs.readFileSync(STATS) : null;
const restoreStats = () => {
  if (snapshot) fs.writeFileSync(STATS, snapshot);
  else if (fs.existsSync(STATS)) fs.unlinkSync(STATS);
};

test('missing or corrupt activity history is marked unavailable, not treated as zero activity', () => {
  try {
    fs.writeFileSync(STATS, '{broken json');
    const corrupt = database.getGroupMemberActivitySnapshot('120363000000000199@g.us');
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.available, false);

    const groupJid = '120363000000000199@g.us';
    fs.writeFileSync(STATS, '{}');
    const noHistory = database.getGroupMemberActivitySnapshot(groupJid);
    assert.equal(noHistory.ok, true);
    assert.equal(noHistory.available, false);

    fs.writeFileSync(STATS, JSON.stringify({ [groupJid]: { malformed: { users: {} } } }));
    const malformed = database.getGroupMemberActivitySnapshot(groupJid);
    assert.equal(malformed.ok, true);
    assert.equal(malformed.available, false);
  } finally {
    restoreStats();
  }
});

test('default inactivity uses last activity and counts never-active established members', () => {
  const now = Date.now();
  const windowMs = 14 * 24 * 60 * 60 * 1000;
  const result = inactiveFromActivity(
    '120363000000000199@g.us',
    {
      '27899990001@s.whatsapp.net': { lastActive: now - 2 * windowMs, totalMessages: 3 },
      '27899990002@s.whatsapp.net': { lastActive: now - 1_000, totalMessages: 4 },
      '27899990003@s.whatsapp.net': { lastActive: null, totalMessages: 0 },
    },
    { inactiveWindow: windowMs, minMessages: 1 },
    now,
    {},
  );

  assert.ok(result['27899990001@s.whatsapp.net']);
  assert.equal(result['27899990002@s.whatsapp.net'], undefined);
  assert.ok(result['27899990003@s.whatsapp.net']);
});

test('minimum-message rule identifies low-volume recent members instead of calling them silent', () => {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const jid = '27899990004@s.whatsapp.net';
  const stats = { [today]: { total: 1, users: { [jid]: 1 }, hours: {} } };
  const result = inactiveFromActivity(
    '120363000000000199@g.us',
    { [jid]: { lastActive: now - 60_000, totalMessages: 1 } },
    { inactiveWindow: 14 * 24 * 60 * 60 * 1000, minMessages: 2 },
    now,
    stats,
  );

  assert.equal(result[jid].windowMsgs, 1);
  assert.ok(result[jid].lastActive > now - 14 * 24 * 60 * 60 * 1000);
});
