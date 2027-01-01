'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const DB = path.join(__dirname, '..', 'database', 'kickConfig.json');
const snapshot = fs.existsSync(DB) ? fs.readFileSync(DB) : null;
const settings = require('../utils/kickSettings');

test.after(() => {
  if (snapshot) fs.writeFileSync(DB, snapshot);
  else if (fs.existsSync(DB)) fs.unlinkSync(DB);
});

test('first-seen tenure and rejoin reset are scoped to one group', () => {
  const groupA = '120363000000000101@g.us';
  const groupB = '120363000000000102@g.us';
  const member = ['27812345678'];

  settings.ensureFirstSeen(groupA, [member], 1_000);
  settings.ensureFirstSeen(groupB, [member], 5_000);

  assert.equal(settings.getFirstSeen(groupA, member).first, 1_000);
  assert.equal(settings.getFirstSeen(groupB, member).first, 5_000);

  settings.resetFirstSeen(groupB, member, 9_000);
  assert.equal(settings.getFirstSeen(groupB, member).first, 9_000);
  assert.equal(settings.getFirstSeen(groupA, member).first, 1_000);
});
