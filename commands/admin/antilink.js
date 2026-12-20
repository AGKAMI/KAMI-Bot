/**
 * Antilink Command - Toggle antilink protection with delete/kick options
 */

const database = require('../../database');
const config = require('../../config');
const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');

module.exports = {
  name: 'antilink',
  reactions: { received: '🚧', done: '🚫' },
  aliases: [],
  category: 'admin',
  description: 'Configure antilink protection (delete/kick/warn)',
  usage: '.antilink <on/off/set delete|kick|warn/get>',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,
  
  async execute(sock, msg, args, extra) {
    try {
      if (!args[0]) {
        const settings = database.getGroupSettings(extra.from);
        const statusText = buildStatus(settings);
        const isOn = settings.antilink;
        return sendButtons(sock, extra.from, {
          text: statusText,
          footer: 'Antilink Settings',
          buttons: [
            { id: 'admin:antilink:on', text: '✅ Enable' },
            { id: 'admin:antilink:off', text: '🚫 Disable' },
            { id: 'admin:antilink:set:warn', text: '🛡️ Action: Warn' },
            { id: 'admin:antilink:set:delete', text: '🗑️ Action: Delete' },
            { id: 'admin:antilink:set:kick', text: '👢 Action: Kick' },
          ],
        }, { quoted: msg });
      }
      
      const opt = args[0].toLowerCase();
      
      if (opt === 'on') {
        if (database.getGroupSettings(extra.from).antilink) {
          return extra.reply(`✅ *SUCCESS*\n\nAntilink was already on`);
        }
        database.updateGroupSettings(extra.from, { antilink: true });
        return extra.reply(`✅ *SUCCESS*\n\nAntilink turned ON`);
      }
      
      if (opt === 'off') {
        database.updateGroupSettings(extra.from, { antilink: false });
        return extra.reply('✅ *SUCCESS*\n\nAntilink turned OFF');
      }
      
      if (opt === 'set') {
        if (args.length < 2) {
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nGive an action: ${config.prefix || '.'}antilink set delete | kick | warn`);
        }
        
        const setAction = args[1].toLowerCase();
        if (!['delete', 'kick', 'warn'].includes(setAction)) {
          extra.fail();
          return extra.reply(`❌ *ERROR*\n\nNo good: action — choose delete, kick, or warn`);
        }
        
        database.updateGroupSettings(extra.from, { 
          antilinkAction: setAction,
          antilink: true // Auto-enable when setting action
        });
        return extra.reply(`✅ *SUCCESS*\n\nAntilink action set to ${setAction}`);
      }
      
      if (opt === 'get') {
        const settings = database.getGroupSettings(extra.from);
        const status = settings.antilink ? 'ON' : 'OFF';
        const action = settings.antilinkAction || 'delete';
        return extra.reply(`🔗 ANTILINK CONFIG\n\n*Status:* ${status}\n*Action:* ${action}`);
      }
      
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\nUse ${config.prefix || '.'}antilink for usage`);
      
    } catch (error) {
      extra.fail();
      await extra.reply(`❌ *ERROR*\n\nSomething went wrong — try again`);
    }
  }
};

function buildStatus(settings) {
  const status = settings.antilink ? 'ON' : 'OFF';
  const action = settings.antilinkAction || 'delete';

  return (
    `🔗 *ANTILINK STATUS*\n\n` +
    `⚡ *Status:* ${status}\n` +
    `🔨 *Action:* ${action} (warn/delete/kick)\n\n` +
    `> 💡 _Warn = warn 3 times then auto-kick_`
  );
}

// Button handlers
onButton('admin:antilink:on', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antilink: true });
  await sock.sendMessage(from, {
    text: `✅ *ANTILINK ON*\n\n_Antilink protection activated_`,
  }, { quoted: msg });
});

onButton('admin:antilink:off', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antilink: false });
  await sock.sendMessage(from, {
    text: `✅ *ANTILINK OFF*\n\n_Antilink protection disabled_`,
  }, { quoted: msg });
});

onButton('admin:antilink:set:warn', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antilinkAction: 'warn', antilink: true });
  await sock.sendMessage(from, {
    text: `✅ *ANTILINK ACTION*\n\n_Action set to warn_`,
  }, { quoted: msg });
});

onButton('admin:antilink:set:delete', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antilinkAction: 'delete', antilink: true });
  await sock.sendMessage(from, {
    text: `✅ *ANTILINK ACTION*\n\n_Action set to delete_`,
  }, { quoted: msg });
});

onButton('admin:antilink:set:kick', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antilinkAction: 'kick', antilink: true });
  await sock.sendMessage(from, {
    text: `✅ *ANTILINK ACTION*\n\n_Action set to kick_`,
  }, { quoted: msg });
});
