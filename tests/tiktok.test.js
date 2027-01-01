'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { _internals } = require('../commands/media/tiktok');
const { extractEmbedUrl, isPlaceholder, isBlockedHost, extractVideoId, extractSlideshowImages, sendVideo } = _internals;

test('extractEmbedUrl: raw v45 URL, decodes HTML entities', () => {
  const html = '<script>{"playAddr":"https://v45.tiktokcdn-eu.com/aaa/bbb/video/tos/alisg/x/?a=1&amp;bti=ODsz&amp;&amp;policy=2&signature=abc"}</script>';
  const url = extractEmbedUrl(html);
  assert.ok(url, 'expected a URL');
  assert.ok(url.startsWith('https://v45.tiktokcdn-eu.com/'), url);
  assert.ok(url.includes('/video/tos/'), url);
  assert.ok(!url.includes('&amp;'), 'entities must be decoded');
  assert.ok(url.includes('bti=ODsz&&'), url);
});

test('extractEmbedUrl: JSON-escaped slashes', () => {
  const html = 'playAddr\\":\\"https:\\u002F\\u002Fv45.tiktokcdn-eu.com\\u002Fp\\u002Fx\\u002Fvideo\\u002Ftos\\u002Fsg\\u002Fv\\u002F?q=1&amp;z=2\\"';
  const url = extractEmbedUrl(html);
  assert.ok(url, 'expected a URL');
  assert.ok(url.startsWith('https://v45.tiktokcdn-eu.com/'), url);
  assert.ok(url.includes('/video/tos/'), url);
  assert.ok(url.includes('z=2'), url);
  assert.ok(!url.includes('\\u002F'), 'escapes must be decoded');
});

test('extractEmbedUrl: no video URL -> null', () => {
  assert.equal(extractEmbedUrl('<html>nothing here</html>'), null);
  assert.equal(extractEmbedUrl(''), null);
  assert.equal(extractEmbedUrl(null), null);
});

test('isBlockedHost: tikcdn promo-clip host is blocked, real hosts are not', () => {
  // tikcdn serves the re-encoded ssstik promo clip instead of the real
  // video — must never be downloaded or URL-sent.
  assert.equal(isBlockedHost('https://tikcdn.io/ssstik/7312456789012345678'), true);
  assert.equal(isBlockedHost('https://www.tiktokcdn-eu.com/foo/video'), false);
  assert.equal(isBlockedHost('https://v16m-default.akamaized.net/x.mp4'), false);
  assert.equal(isBlockedHost(null), false);
});

test('isPlaceholder: real content is not the anti-leech clip', () => {
  assert.equal(isPlaceholder(Buffer.from('definitely not a tiktok placeholder video')), false);
});

test('extractVideoId: /video/ links', () => {
  assert.equal(extractVideoId('https://www.tiktok.com/@user/video/7412345678901234567'), '7412345678901234567');
});

test('extractVideoId: /photo/ links (slideshows share photo-mode URLs)', () => {
  assert.equal(extractVideoId('https://www.tiktok.com/@user/photo/7412345678901234567'), '7412345678901234567');
  assert.equal(extractVideoId('https://www.tiktok.com/@user/photo/7412345678901234567?is_from_webapp=1'), '7412345678901234567');
});

test('extractVideoId: no numeric id -> null', () => {
  assert.equal(extractVideoId('https://www.tiktok.com/@user'), null);
  assert.equal(extractVideoId(''), null);
});

test('extractSlideshowImages: legacy aweme.images[].url_list', () => {
  const images = extractSlideshowImages({
    images: [
      { url_list: ['https://cdn.example/a.jpg'] },
      { url_list: ['https://cdn.example/b.jpg'] },
      { url_list: [] }
    ]
  });
  assert.deepEqual(images, ['https://cdn.example/a.jpg', 'https://cdn.example/b.jpg']);
});

test('extractSlideshowImages: photo-mode image_post_info nested display_image', () => {
  const images = extractSlideshowImages({
    images: [],
    image_post_info: {
      images: [
        { display_image: { url_list: ['https://cdn.example/c.jpg'] }, thumbnail: { url_list: ['https://cdn.example/c-thumb.jpg'] } },
        { thumbnail: { url_list: ['https://cdn.example/d-thumb.jpg'] } },
        { display_image: { url_list: [] } }
      ]
    }
  });
  assert.deepEqual(images, ['https://cdn.example/c.jpg', 'https://cdn.example/d-thumb.jpg']);
});

test('extractSlideshowImages: no images at all -> empty (regular video aweme)', () => {
  assert.deepEqual(extractSlideshowImages({}), []);
  assert.deepEqual(extractSlideshowImages({ video: { play_addr: { url_list: ['https://cdn.example/v.mp4'] } } }), []);
});

test('sendVideo records CDN download errors with a download stage label', async () => {
  const result = await sendVideo(
    {}, 'chat', 'https://cdn.example/video.mp4', 'clip', {}, {},
    { downloadToTempFile: async () => { throw new Error('Request failed with status code 403'); } },
  );

  assert.deepEqual(result, {
    sent: false,
    error: 'download: Request failed with status code 403',
  });
});

test('sendVideo retries a yt-dlp CDN 403 by downloading through yt-dlp itself', async () => {
  let fallbackUrl;
  let sent = false;
  const result = await sendVideo(
    { sendMessage: async () => { sent = true; } },
    'chat', 'https://cdn.example/video.mp4', 'clip', {}, {},
    {
      ytDlpSourceUrl: 'https://vt.tiktok.com/example/',
      downloadToTempFile: async () => { throw new Error('Request failed with status code 403'); },
      downloadWithYtDlp: async url => {
        fallbackUrl = url;
        return { path: '/tmp/no-file-needed.mp4', size: 2048 };
      },
    },
  );

  assert.deepEqual(result, { sent: true });
  assert.equal(fallbackUrl, 'https://vt.tiktok.com/example/');
  assert.equal(sent, true);
});

test('sendVideo records WhatsApp upload errors separately from CDN download errors', async () => {
  const result = await sendVideo(
    { sendMessage: async () => { throw new Error('media upload rejected'); } },
    'chat', 'https://cdn.example/video.mp4', 'clip', {}, {},
    { downloadToTempFile: async () => ({ path: '/tmp/no-file-needed.mp4', size: 1024 }) },
  );

  assert.deepEqual(result, {
    sent: false,
    error: 'WhatsApp upload: media upload rejected',
  });
});

test('downloadWithYtDlp uses bounded, size-capped local file output', async () => {
  const { downloadWithYtDlp, YTDLP_DOWNLOAD_TIMEOUT_MS } = _internals;
  let call;
  let outputPath;
  const result = await downloadWithYtDlp('https://vt.tiktok.com/example/', async (...args) => {
    call = args;
    outputPath = args[1][args[1].indexOf('-o') + 1];
    fs.writeFileSync(outputPath, Buffer.alloc(2048));
  });

  try {
    assert.equal(result.path, outputPath);
    assert.equal(result.size, 2048);
    assert.ok(call[1].includes('--max-filesize'));
    assert.equal(call[1][call[1].indexOf('--max-filesize') + 1], '16M');
    assert.equal(call[2].timeout, YTDLP_DOWNLOAD_TIMEOUT_MS);
  } finally {
    await fs.promises.unlink(outputPath).catch(() => {});
  }
});

test('methodYtDlp: returns selected mp4 metadata with extractor headers', async () => {
  const { methodYtDlp, YTDLP_TIMEOUT_MS } = _internals;
  let call;
  const result = await methodYtDlp('https://www.tiktok.com/@creator/video/7412345678901234567', async (...args) => {
    call = args;
    return { stdout: JSON.stringify({
      title: 'Free test video',
      url: 'https://v16m.tiktokcdn.com/video.mp4',
      http_headers: { Referer: 'https://www.tiktok.com/' },
    }) };
  });

  assert.equal(result.type, 'video');
  assert.equal(result.videoUrl, 'https://v16m.tiktokcdn.com/video.mp4');
  assert.equal(result.title, 'Free test video');
  assert.deepEqual(result.videoHeaders, { Referer: 'https://www.tiktok.com/' });
  assert.equal(result.ytDlpSourceUrl, 'https://www.tiktok.com/@creator/video/7412345678901234567');
  assert.ok(call[1].includes('--dump-single-json'));
  assert.equal(call[2].timeout, YTDLP_TIMEOUT_MS);
});

test('methodYtDlp: parses photo entries from its JSON playlist result', async () => {
  const { methodYtDlp } = _internals;
  const result = await methodYtDlp('https://www.tiktok.com/@creator/photo/7412345678901234567', async () => ({
    stdout: JSON.stringify({
      title: 'Photo post',
      entries: [
        { ext: 'jpg', url: 'https://cdn.example/1.jpg' },
        { ext: 'webp', url: 'https://cdn.example/2.webp' },
        { ext: 'mp4', url: 'https://cdn.example/video.mp4' },
      ],
    }),
  }));

  assert.deepEqual(result, {
    type: 'slideshow',
    images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.webp'],
    title: 'Photo post',
  });
});

test('methodYtDlp: rejects empty or non-video metadata', async () => {
  const { methodYtDlp } = _internals;
  await assert.rejects(
    methodYtDlp('https://www.tiktok.com/@creator/video/7412345678901234567', async () => ({ stdout: 'not json' })),
    /yt-dlp: invalid metadata JSON/
  );
  await assert.rejects(
    methodYtDlp('https://www.tiktok.com/@creator/video/7412345678901234567', async () => ({ stdout: JSON.stringify({ title: 'No formats' }) })),
    /yt-dlp: no combined video URL/
  );
});
