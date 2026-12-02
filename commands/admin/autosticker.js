/**
 * AutoSticker Command - Enable or disable auto-sticker conversion
 */

const database = require('../../database');
const config = require('../../config');
const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');

module.exports = {
  name: 'autosticker',
  reactions: { received: '⚡', done: '✅' },
  aliases: ['autos', 'asticker'],
  category: 'admin',
  description: 'Turn auto-stickers on or off (images and videos become stickers by themselves)',
  usage: '.autosticker <on/off>',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: false,
  
  async execute(sock, msg, args, extra) {
    const prefix = config.prefix || '.';
    try {
      if (!args[0]) {
        const settings = database.getGroupSettings(extra.from);
        const isOn = settings.autosticker;
        const status = isOn ? 'ON' : 'OFF';
        const statusText = `📌 AUTOSTICKER STATUS\n\n` +
          `*Status:* ${status}\n\n` +
          `On, every image and video goes straight to sticker, ${voice.tag('affirm')}\n\n` +
          `📱 *Usage:*\n` +
          `• ${prefix}autosticker on\n` +
          `• ${prefix}autosticker off`;
        return sendButtons(sock, extra.from, {
          text: statusText,
          footer: 'Autosticker Settings',
          buttons: [
            { id: 'admin:autosticker:on', text: '📌 Enable Autosticker' },
            { id: 'admin:autosticker:off', text: '🚫 Disable Autosticker' },
          ],
        }, { quoted: msg });
      }
      
      const opt = args[0].toLowerCase();
      
      if (opt === 'on') {
        if (database.getGroupSettings(extra.from).autosticker) {
          return extra.reply(`✅ *SUCCESS*\n\nAutosticker was already on`);
        }
        database.updateGroupSettings(extra.from, { autosticker: true });
        return extra.reply(`✅ *SUCCESS*\n\nAutosticker turned ON\n\nNow every image and video goes straight to sticker`);
      }
      
      if (opt === 'off') {
        if (!database.getGroupSettings(extra.from).autosticker) {
          return extra.reply(`⚠️ *WARNING*\n\nAutosticker is off already`);
        }
        database.updateGroupSettings(extra.from, { autosticker: false });
        return extra.reply(`✅ *SUCCESS*\n\nAutosticker turned OFF`);
      }
      
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\nNo good: option\nUsage: ${prefix}autosticker <on/off>`);
    } catch (error) {
      console.error('[AutoSticker Command Error]:', error);
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\nCouldn't update the autosticker setting`);
    }
  }
};

// Button handlers
onButton('admin:autosticker:on', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { autosticker: true });
  await sock.sendMessage(from, {
    text: `✅ AUTOSTICKER ON\n\n_Autosticker turned ON — every image and video becomes a sticker_`,
  }, { quoted: msg });
});

onButton('admin:autosticker:off', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { autosticker: false });
  await sock.sendMessage(from, {
    text: `✅ AUTOSTICKER OFF\n\n_Autosticker turned OFF_`,
  }, { quoted: msg });
});

