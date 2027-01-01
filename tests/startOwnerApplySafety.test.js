'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config');
const database = require('../database');
const start = require('../commands/general/start');
const applyCommand = require('../commands/crew/apply');
const { createApplication } = require('../commands/crew/applyHelper');

const ownerJid = `${database.canonicalNumber(config.ownerNumber[0])}@s.whatsapp.net`;

test('owner team selection reports verified membership instead of sending cards or unblocking notice', async () => {
  const sent = [];
  const bot = {
    groupMetadata: async () => ({ participants: [{ id: ownerJid }] }),
    sendMessage: async (to, message) => { sent.push({ to, message }); },
    relayMessage: async () => { throw new Error('owner must never receive interactive team cards'); },
  };

  const result = await start.sendTeamCards(bot, ownerJid, ownerJid);
  assert.equal(await start.sendApplyDmNotice(bot, ownerJid), false);

  assert.equal(result.owner, true);
  assert.equal(result.allGroupsConfirmed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, ownerJid);
  assert.match(sent[0].message.text, /already in every team group/i);
  for (const key of ['KSSMP', 'KSSPS', 'SSRS', 'KSSMS']) {
    assert.match(sent[0].message.text, new RegExp(config.crewTeams[key].name));
  }
  assert.doesNotMatch(sent[0].message.text, /UNBLOCKED|TEAM SELECTION SENT/i);
});

test('owner .apply phone-invite resolves to a private status reply, not an unblock or card send', async () => {
  const sent = [];
  const bot = {
    user: { id: '19999999999@s.whatsapp.net' },
    groupMetadata: async () => ({ participants: [{ id: ownerJid }] }),
    sendMessage: async (to, message) => { sent.push({ to, message }); },
    relayMessage: async () => { throw new Error('owner must never receive interactive team cards'); },
  };
  const localOwnerNumber = config.ownerNumber[0];
  const groupJid = '120363000000000199@g.us';
  const msg = {
    key: { participant: ownerJid, remoteJid: groupJid },
    message: { conversation: `!apply ${localOwnerNumber}` },
  };
  const replied = [];
  await applyCommand.execute(bot, msg, [localOwnerNumber], {
    sender: ownerJid,
    from: groupJid,
    isOwner: true,
    reply: async text => replied.push(text),
    fail: () => {},
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, ownerJid);
  assert.match(sent[0].message.text, /OWNER TEAM STATUS/);
  assert.doesNotMatch(sent[0].message.text, /UNBLOCKED|TEAM SELECTION SENT/i);
  assert.deepEqual(replied, []);
});

test('owner target is recognized in local and international phone forms', () => {
  for (const ownerNumber of config.ownerNumber) {
    assert.equal(start.isOwnerNumber(`${database.canonicalNumber(ownerNumber)}@s.whatsapp.net`), true);
    assert.equal(start.isOwnerNumber(ownerNumber), true);
  }
  assert.equal(start.isOwnerNumber('27849998888@s.whatsapp.net'), false);
});

test('failed membership metadata fails closed instead of offering unknown teams', async () => {
  const ordinaryApplicant = '27849998888@s.whatsapp.net';
  const availability = await start.getAvailableTeams({
    groupMetadata: async () => { throw new Error('temporary metadata failure'); },
  }, ordinaryApplicant);

  assert.deepEqual(availability.available, []);
  assert.equal(availability.membershipUnknown.size, Object.keys(config.crewTeams).filter(key => key !== 'SSGENERAL').length);
});

test('shared application helper refuses to create an owner application or form DM', async () => {
  const replies = [];
  const sock = { sendMessage: async () => { throw new Error('no owner form DM expected'); } };
  const result = await createApplication(sock, ownerJid, 'KSSMP', {
    replyFn: async text => replies.push(text),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'owner_account');
  assert.equal(replies.length, 1);
  assert.match(replies[0], /owner accounts aren't applicants/i);
});
