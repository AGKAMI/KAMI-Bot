/**
 * Welcome - Enable/disable welcome messages
 */

const db = require('../../database');
const config = require('../../config');
const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');

module.exports = {
  name: 'welcome',
  reactions: { received: '👋', done: '🎉' },
  aliases: ['welcomeon', 'welcomeoff'],
  category: 'admin',
  description: 'Enable/disable welcome messages',
  usage: 'welcome on/off',
  groupOnly: true,
  ownerOnly: false, adminOnly: true,
  botAdminNeeded: true,
  execute: async (sock, msg, args, extra) => {
    try {
      const groupId = msg.key.remoteJid;
      const action = args[0]?.toLowerCase();
      
      if (!action || !['on', 'off'].includes(action)) {
        const groupSettings = db.getGroupSettings(groupId);
        const isOn = groupSettings.welcome;
        const status = isOn ? '✅ Enabled' : '❌ Disabled';
        const statusText = `👋 WELCOME MESSAGES\n\n*Status:* ${status}\n*Message*: ${groupSettings.welcomeMessage}\n\n📱 *Usage:* ${config.prefix || '.'}welcome on/off\n💡 *Customize*: ${config.prefix || '.'}setwelcome <message>`;
        return sendButtons(sock, groupId, {
          text: statusText,
          footer: 'Welcome Settings',
          buttons: [
            { id: 'admin:welcome:on', text: '👋 Enable Welcome' },
            { id: 'admin:welcome:off', text: '🚫 Disable Welcome' },
          ],
        }, { quoted: msg });
      }
      
      const enable = action === 'on';
      db.updateGroupSettings(groupId, { welcome: enable });
      
      await sock.sendMessage(groupId, {
        text: `✅ *SUCCESS*\n\nWelcome messages ${enable ? 'enabled' : 'disabled'}${enable ? '\n\nNew members get a welcome now' : ''}`
      }, { quoted: msg });
      
    } catch (error) {
      console.error('Welcome Error:', error);
      extra.fail();
      await sock.sendMessage(msg.key.remoteJid, {
        text: `❌ *ERROR*\n\nSomething went wrong — try again`
      }, { quoted: msg });
    }
  }
};

// Button handlers
onButton('admin:welcome:on', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { welcome: true });
  await sock.sendMessage(from, {
    text: `✅ WELCOME ON\n\n_Welcome messages enabled_`,
  }, { quoted: msg });
});

onButton('admin:welcome:off', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { welcome: false });
  await sock.sendMessage(from, {
    text: `✅ WELCOME OFF\n\n_Welcome messages disabled_`,
  }, { quoted: msg });
});
