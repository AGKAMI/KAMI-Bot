'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _internals } = require('../handler');

const hasAntilinkMatch = _internals.hasAntilinkMatch;

test('visible URLs in message text remain detectable', () => {
  assert.equal(hasAntilinkMatch({ conversation: 'Join at https://example.com/group' }, 'Join at https://example.com/group'), true);
});

test('hidden link-preview destination triggers anti-link without a visible body URL', () => {
  const forwardedPreview = {
    extendedTextMessage: {
      text: 'Check this out',
      contextInfo: {
        isForwarded: true,
        externalAdReply: {
          title: 'Channel post',
          sourceUrl: 'https://example.com/channel/post',
          thumbnailUrl: 'https://cdn.example.net/thumb.jpg',
        },
      },
    },
  };

  assert.equal(hasAntilinkMatch(forwardedPreview, 'Check this out'), true);
});

test('preview media and thumbnail URLs alone do not trigger anti-link', () => {
  const previewAssetsOnly = {
    extendedTextMessage: {
      text: 'Forwarded photo',
      contextInfo: {
        externalAdReply: {
          title: 'Photo',
          mediaUrl: 'https://cdn.example.com/media.jpg',
          thumbnailUrl: 'https://cdn.example.com/thumb.jpg',
        },
      },
    },
  };

  assert.equal(hasAntilinkMatch(previewAssetsOnly, 'Forwarded photo'), false);
});

test('forwarding metadata without a destination URL does not trigger anti-link', () => {
  const ordinaryForward = {
    extendedTextMessage: {
      text: 'Hello team',
      contextInfo: { isForwarded: true, forwardingScore: 1 },
    },
  };

  assert.equal(hasAntilinkMatch(ordinaryForward, 'Hello team'), false);
});
