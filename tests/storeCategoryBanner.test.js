const test = require('node:test');
const assert = require('node:assert/strict');
const { sendCategoryBanner } = require('../commands/general/cpm2shop');

test('Vanta Garage category banner sends only the category cover supplied by the store', async () => {
  const sent = [];
  const sock = {
    async sendMessage(chatId, content, options) {
      sent.push({ chatId, content, options });
    },
  };
  const quoted = { key: { id: 'quoted-message' } };

  await sendCategoryBanner(sock, 'test@s.whatsapp.net', {
    id: 'coupes',
    name: 'Coupes',
    description: 'Two-door builds',
    imageUrl: '/covers/categories/coupes.jpg',
  }, quoted);

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].content.image, {
    url: 'https://cpm2-bay.vercel.app/covers/categories/coupes.jpg',
  });
  assert.equal(sent[0].content.caption, '*COUPES*\n_Two-door builds_');
  assert.deepEqual(sent[0].options, { quoted });
});

test('categories without a store cover do not send a fallback/global banner', async () => {
  let sends = 0;
  const sock = { async sendMessage() { sends += 1; } };

  await sendCategoryBanner(sock, 'test@s.whatsapp.net', {
    id: 'accounts',
    name: 'Accounts',
  });

  assert.equal(sends, 0);
});
