'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const database = require('../database');

const NON_CREW_GROUP = '555666777888@g.us';

test('crew event lookup on a group without a crew record is an empty result', () => {
  assert.deepEqual(database.getCrewEvents(NON_CREW_GROUP), {});
  assert.equal(database.getTeam(NON_CREW_GROUP), null, 'read-only lookup does not create a phantom group');
});

test('custom-role lookup on a group without a crew record returns safe defaults', () => {
  assert.deepEqual(database.getCustomRoles(NON_CREW_GROUP), ['member', 'officer', 'co-leader', 'leader']);
});

test('crew root is always a usable object with groups and teamMap maps', () => {
  const crew = database.getCrew();
  assert.ok(crew && typeof crew === 'object' && !Array.isArray(crew));
  assert.ok(crew.groups && typeof crew.groups === 'object' && !Array.isArray(crew.groups));
  assert.ok(crew.teamMap && typeof crew.teamMap === 'object' && !Array.isArray(crew.teamMap));
});
