'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { _internals: song } = require('../commands/media/song');
const { _internals: instagram } = require('../commands/media/instagram');
const { _internals: video } = require('../commands/media/video');

test('Instagram downloader extracts only a real Instagram URL from the command text', () => {
  assert.equal(
    instagram.extractInstagramUrl('.ig https://www.instagram.com/reel/ABC123/'),
    'https://www.instagram.com/reel/ABC123/',
  );
  assert.equal(
    instagram.extractInstagramUrl('.instagram https://instagram.com/p/XYZ/?igsh=123'),
    'https://instagram.com/p/XYZ/?igsh=123',
  );
  assert.equal(
    instagram.extractInstagramUrl('.ig https://instagr.am/p/XYZ/).'),
    'https://instagr.am/p/XYZ/',
  );
  assert.equal(instagram.extractInstagramUrl('.ig https://instagram.com.evil.example/reel/a'), null);
  assert.equal(instagram.extractInstagramUrl('.ig nothing here'), null);
});

test('song downloader resolves yt-dlp from configured locations before PATH', () => {
  const exists = (candidate) => candidate === '/custom/yt-dlp' || candidate === '/repo/bin/yt-dlp';
  assert.equal(song.resolveYtDlpPath({
    envPath: '/custom/yt-dlp',
    configuredPath: '/config/yt-dlp',
    repoPath: '/repo/bin/yt-dlp',
    legacyPath: '/legacy/yt-dlp',
    exists,
  }), '/custom/yt-dlp');
  assert.equal(song.resolveYtDlpPath({
    envPath: '',
    configuredPath: '',
    repoPath: '/repo/bin/yt-dlp',
    legacyPath: '/legacy/yt-dlp',
    exists,
  }), '/repo/bin/yt-dlp');
  assert.equal(song.resolveYtDlpPath({
    envPath: '', configuredPath: '', repoPath: '/missing/repo', legacyPath: '/missing/legacy',
    exists: () => false,
  }), 'yt-dlp');
});

test('song audio temp paths are unique mp3 files in the requested temp directory', () => {
  const first = song.createAudioOutputPath('/tmp/kami-test');
  const second = song.createAudioOutputPath('/tmp/kami-test');
  assert.equal(path.dirname(first), '/tmp/kami-test');
  assert.match(first, /\.mp3$/);
  assert.notEqual(first, second);
});

test('YouTube video requests queue up to the cap and then drain serially', async () => {
  let started = 0;
  let completed = 0;
  let resolveAll;
  const allDone = new Promise((resolve) => { resolveAll = resolve; });
  const task = () => new Promise((resolve) => {
    started += 1;
    setTimeout(() => {
      completed += 1;
      if (completed === 4) resolveAll();
      resolve();
    }, 5);
  });

  assert.deepEqual(video.scheduleDownload(task), { accepted: true, queued: false, position: 1 });
  assert.deepEqual(video.scheduleDownload(task), { accepted: true, queued: true, position: 1 });
  assert.deepEqual(video.scheduleDownload(task), { accepted: true, queued: true, position: 2 });
  assert.deepEqual(video.scheduleDownload(task), { accepted: true, queued: true, position: 3 });
  assert.deepEqual(video.scheduleDownload(task), { accepted: false, queued: true, position: null });

  await allDone;
  assert.equal(started, 4);
});
