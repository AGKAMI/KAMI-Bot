'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _internals } = require('../handler');

const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000002@g.us';
const isGroupTagMessage = _internals.isGroupTagMessage;

test('forwarded channel/newsletter content is not treated as a group tag', () => {
  const forwardedChannelPost = {
    key: { remoteJid: GROUP },
    message: {
      extendedTextMessage: {
        text: 'Share this post with 30 CPM groups',
        contextInfo: {
          isForwarded: true,
          forwardingScore: 1,
          forwardedNewsletterMessageInfo: { newsletterJid: '123456789@newsletter' },
        },
      },
    },
  };

  assert.equal(isGroupTagMessage(forwardedChannelPost, GROUP), false);
});

test('quoted or forwarded metadata alone is not a group tag', () => {
  const ordinaryForward = {
    message: {
      imageMessage: {
        caption: 'Check this out',
        contextInfo: { isForwarded: true, quotedMessageTimestamp: 12345 },
      },
    },
  };

  assert.equal(isGroupTagMessage(ordinaryForward, GROUP), false);
});

test('explicit groupMentions for this group trigger anti-tag protection', () => {
  const taggedMessage = {
    message: {
      extendedTextMessage: {
        text: '@everyone',
        contextInfo: { groupMentions: [{ groupJid: GROUP, groupSubject: 'Test Group' }] },
      },
    },
  };

  assert.equal(isGroupTagMessage(taggedMessage, GROUP), true);
});

test('groupMentions for another group do not trigger protection in this group', () => {
  const otherGroupTag = {
    message: {
      conversation: 'forwarded text',
      contextInfo: { groupMentions: [{ groupJid: OTHER_GROUP, groupSubject: 'Other Group' }] },
    },
  };

  assert.equal(isGroupTagMessage(otherGroupTag, GROUP), false);
});

test('explicit status group-mention message types remain protected', () => {
  assert.equal(isGroupTagMessage({ message: { groupStatusMentionMessage: {} } }, GROUP), true);
  assert.equal(isGroupTagMessage({ message: { protocolMessage: { type: 25 } } }, GROUP), true);
});
