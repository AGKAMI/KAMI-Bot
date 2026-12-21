'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tracker = require('../utils/groupExitTracker');
const botLogger = require('../utils/botLogger');

const botJid = '27833882383@s.whatsapp.net';
const freshGroup = () => `120363${Date.now()}${Math.floor(Math.random() * 10000)}@g.us`;
const trackerEvents = groupJid => botLogger.getLogs({ type: 'bot_group_tracker' }, 2000)
  .filter(entry => entry.groupJid === groupJid);

test('records a self-leave event when there is no local remove call', () => {
  tracker.resetForTests();
  const groupJid = freshGroup();
  const sock = { user: { id: botJid, lid: '991122334455@lid' } };

  assert.equal(tracker.recordParticipantUpdate(sock, {
    id: groupJid,
    action: 'leave',
    participants: [botJid],
  }), true);

  const exit = trackerEvents(groupJid).find(entry => entry.event === 'self_exit_observed');
  assert.ok(exit);
  assert.equal(exit.action, 'leave');
  assert.equal(exit.inferredReason, 'self_leave_event_no_local_remove_call_seen');
  assert.equal(exit.authorJid, null);
});

test('correlates a bot-targeted remove API call with the resulting exit', async () => {
  tracker.resetForTests();
  const groupJid = freshGroup();
  const sock = {
    user: { id: botJid },
    groupParticipantsUpdate: async () => [{ status: 200 }],
  };
  tracker.install(sock);

  await sock.groupParticipantsUpdate(groupJid, ['27833882383:4@s.whatsapp.net'], 'remove');
  tracker.recordParticipantUpdate(sock, {
    id: groupJid,
    action: 'remove',
    participants: ['27833882383@lid'],
  });

  const exit = trackerEvents(groupJid).find(entry => entry.event === 'self_exit_observed');
  assert.ok(exit);
  assert.equal(exit.inferredReason, 'matching_local_remove_api_accepted');
  assert.ok(exit.localRemoveIntent?.source?.length);
  assert.ok(trackerEvents(groupJid).some(entry => entry.event === 'self_remove_api_result'));
});

test('attributes a removal event with an actor when no local remove was requested', () => {
  tracker.resetForTests();
  const groupJid = freshGroup();
  const sock = { user: { id: botJid } };

  tracker.recordParticipantUpdate(sock, {
    id: groupJid,
    action: 'remove',
    participants: [botJid],
    author: '27123456789@s.whatsapp.net',
  });

  const exit = trackerEvents(groupJid).find(entry => entry.event === 'self_exit_observed');
  assert.equal(exit?.inferredReason, 'another_actor_removed_bot');
});

test('reconnect verification reports accessible groups where the bot is absent', async () => {
  tracker.resetForTests();
  const groupJid = freshGroup();
  const sock = {
    user: { id: botJid },
    groupMetadata: async () => ({ participants: [{ id: '27123456789@s.whatsapp.net' }] }),
  };
  tracker.recordParticipantUpdate(sock, { id: groupJid, action: 'add', participants: [botJid] });

  const result = await tracker.verifyKnownGroups(sock);
  assert.deepEqual(result, [{ groupJid, status: 'missing' }]);
  assert.ok(trackerEvents(groupJid).some(entry => entry.event === 'membership_missing_after_reconnect'));
});

test('does not call a failed metadata lookup proof that the bot left', async () => {
  tracker.resetForTests();
  const groupJid = freshGroup();
  const sock = {
    user: { id: botJid },
    groupMetadata: async () => { throw new Error('forbidden'); },
  };
  tracker.recordParticipantUpdate(sock, { id: groupJid, action: 'add', participants: [botJid] });

  const result = await tracker.verifyKnownGroups(sock);
  assert.equal(result[0].status, 'inconclusive');
  assert.ok(trackerEvents(groupJid).some(entry => entry.event === 'membership_check_inconclusive'));
  assert.ok(!trackerEvents(groupJid).some(entry => entry.event === 'membership_missing_after_reconnect'));
});
