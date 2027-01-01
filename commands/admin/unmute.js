/**
 * Unmute Command - Open group (all members can send)
 */

const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');
const database = require('../../database');
const config = require('../../config');

function isOwner(sender) {
  const num = sender.split(':')[0].split('@')[0].replace(/\D/g, '');
  return (config.ownerNumber || []).some(n => n.replace(/\D/g, '') === num);
}

module.exports = {
    name: 'unmute',
    reactions: { received: '🔊', done: '🔇' },
    aliases: ['open', 'opengroup'],
    category: 'admin',
    description: 'Open the group up (all members can send)',
    usage: '.unmute',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,
    
    async execute(sock, msg, args, extra) {
      try {
        // Owner-muted check — only owner can unmute
        if (database.isOwnerMuted(extra.from) && !extra.isOwner) {
          return extra.reply(
            `🚫 *UNMUTE BLOCKED*\n\n` +
            `The owner muted this group, hey\n\n` +
            `Only the owner can unmute it, shame`
          );
        }

        await sock.groupSettingUpdate(extra.from, 'not_announcement');
        database.clearOwnerMuted(extra.from);
        await sendButtons(sock, extra.from, {
          text: `🔓 UNMUTED\n\nGroup is open\nEveryone can talk now, lekke`,
          footer: 'Unmute Management',
          buttons: [
            { id: 'admin:mute', text: '🔒 Mute' },
          ],
        }, { quoted: msg });
        
      } catch (error) {
        extra.fail();
        await extra.reply(`❌ *ERROR*\n\nSomething went wrong — try again`);
      }
    }
  };

// Button handlers
onButton('admin:mute', async (sock, msg, from, sender, btnId) => {
  if (!from.endsWith('@g.us')) return;
  try {
    await sock.groupSettingUpdate(from, 'announcement');
    await sock.sendMessage(from, {
      text: `🔒 MUTED\n\nGroup is closed — only admins talk now`,
    }, { quoted: msg });
  } catch (e) {
    console.error('[MUTE BTN] Error:', e.message);
    await sock.sendMessage(from, { text: `❌ *MUTE FAILED*\n\n${e.message || "Couldn't close the group"}` }, { quoted: msg });
  }
});

onButton('admin:unmute', async (sock, msg, from, sender, btnId) => {
  if (!from.endsWith('@g.us')) return;
  try {
    if (database.isOwnerMuted(from) && !isOwner(sender)) {
      return await sock.sendMessage(from, {
        text: `🚫 *UNMUTE BLOCKED*\n\nThe owner muted this group, hey — only they can unmute`,
      }, { quoted: msg });
    }
    await sock.groupSettingUpdate(from, 'not_announcement');
    database.clearOwnerMuted(from);
    await sock.sendMessage(from, {
      text: `🔓 UNMUTED\n\nGroup is open — everyone can talk`,
    }, { quoted: msg });
  } catch (e) {
    console.error('[UNMUTE BTN] Error:', e.message);
    await sock.sendMessage(from, { text: `❌ *UNMUTE FAILED*\n\n${e.message || "Couldn't open the group"}` }, { quoted: msg });
  }
});