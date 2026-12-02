/**
 * Antibadword Command - Toggle bad word filter with wildcard/phrase support
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');

module.exports = {
  name: 'antibadword',
  reactions: { received: '🛡️', done: '⛔' },
  aliases: ['badword', 'wordfilter', 'autocensor'],
  category: 'admin',
  description: 'Toggle bad word filter',
  usage: '.antibadword <on/off/status/exempt/exceptions>',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const sub = (args[0] || '').toLowerCase();

      if (!sub || sub === 'status') {
        const settings = database.getGroupSettings(extra.from);
        const statusText = buildStatus(settings, prefix);
        const isOn = settings.antibadword;
        return sendButtons(sock, extra.from, {
          text: statusText,
          footer: 'Antibadword Settings',
          buttons: [
            { id: 'admin:antibadword:on', text: '🛡️ Enable Filter' },
            { id: 'admin:antibadword:off', text: '🚫 Disable Filter' },
          ],
        }, { quoted: msg });
      }

      if (sub === 'on') {
        const settings = database.getGroupSettings(extra.from);
        if (settings.antibadword) {
          return extra.reply(
            `✅ *ANTIBADWORD*\n\n` +
            `_Already on, ${voice.tag('neutral')}_`
          );
        }
        // Seed defaults so the filter works out of the box
        const config = require('../../config');
        const seeded = [...(settings.badwords || [])];
        const defaults = config.defaultBadwords || [];
        for (const w of defaults) {
          if (!seeded.includes(w)) seeded.push(w);
        }
        database.updateGroupSettings(extra.from, { antibadword: true, badwords: seeded });
        return extra.reply(
          `✅ *ANTIBADWORD ON*\n\n` +
          `_Bad word filter switched on with ${seeded.length} patterns, ${voice.tag('affirm')}!_`
        );
      }

      if (sub === 'off') {
        database.updateGroupSettings(extra.from, { antibadword: false });
        return extra.reply(
          `✅ *ANTIBADWORD OFF*\n\n` +
          `_Bad word filter disabled_`
        );
      }

      if (sub === 'set') {
        const action = (args[1] || '').toLowerCase();
        if (!['warn', 'delete', 'kick'].includes(action)) {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\n` +
            `${bold('Usage:')} ${prefix}antibadword set <warn|delete|kick>\n\n` +
            `• _warn_ — warn them but don't delete\n` +
            `• _delete_ — delete the bad message\n` +
            `• _kick_ — delete + kick the user`
          );
        }
        database.updateGroupSettings(extra.from, { badwordAction: action });
        return extra.reply(
          `✅ *ANTIBADWORD SET*\n\n` +
          `🔨 *Action:* ${action}\n\n` +
          `_${voice.lead('affirm')}, bad word action updated!_`
        );
      }

      if (sub === 'exempt') {
        const exemptJid = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
        if (!exemptJid) {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\n` +
            `_Tag a user to exempt_\n\n` +
            `_Example: ${prefix}antibadword exempt @user_`
          );
        }

        const settings = database.getGroupSettings(extra.from);
        const exempt = settings.badwordExempt || [];
        if (exempt.includes(exemptJid)) {
          return extra.reply(
            `⚠️ *ALREADY EXEMPT*\n\n` +
            `${mention(exemptJid)} _is already exempt from the bad word filter_`
          );
        }

        exempt.push(exemptJid);
        database.updateGroupSettings(extra.from, { badwordExempt: exempt });

        return extra.reply(
          `✅ *USER EXEMPTED*\n\n` +
          `👤 *User:* ${mention(exemptJid)}\n` +
          `🛡️ *Status:* Bypasses bad word filter\n\n` +
          `_${voice.lead('affirm')}, exempted!_`,
          [exemptJid]
        );
      }

      if (sub === 'exceptions') {
        const settings = database.getGroupSettings(extra.from);
        const exempt = settings.badwordExempt || [];
        if (exempt.length === 0) {
          return extra.reply(
            `📋 *BADWORD EXCEPTIONS*\n\n` +
            `_No users exempted yet, ${voice.tag('err')}_\n` +
            `_Admins are always exempt by default_`
          );
        }

        const list = exempt.map((j, i) => `${i + 1}. ${mention(j)}`).join('\n');
        return extra.reply(
          `📋 *BADWORD EXCEPTIONS*\n\n` +
          `👑 *Admins:* Always exempt\n` +
          `👥 *Exempt users (${exempt.length}):*\n${list}`,
          exempt
        );
      }

      extra.fail();
      return extra.reply(
        `❌ *ERROR*\n\n` +
        `_Use ${prefix}antibadword for usage_`
      );

    } catch (error) {
      extra.fail();
      await extra.reply(`❌ *ERROR*\n\n_Something went wrong — try again_`);
    }
  }
};

function buildStatus(settings, prefix) {
  const status = settings.antibadword ? 'ON' : 'OFF';
  const words = settings.badwords || [];
  const wildcards = words.filter(w => w.includes('*')).length;
  const phrases = words.filter(w => w.startsWith('"') && w.endsWith('"')).length;
  const simple = words.length - wildcards - phrases;
  const exempt = settings.badwordExempt || [];
  const action = settings.badwordAction || 'delete';

  return (
    `🛡️ *ANTIBADWORD STATUS*\n\n` +
    `⚡ *Status:* ${status}\n` +
    `🔨 *Action:* ${action} (warn/delete/kick)\n` +
    `📝 *Patterns:* ${wildcards} wildcards, ${phrases} phrases, ${simple} simple\n` +
    `📊 *Total:* ${words.length} patterns\n` +
    `👥 *Exempt:* ${exempt.length} users + admins\n\n` +
    `📱 *Commands:*\n` +
    `• _${prefix}antibadword on_ — enable (auto-seeds SA slurs)\n` +
    `• _${prefix}antibadword off_\n` +
    `• _${prefix}antibadword set <warn|delete|kick>_\n` +
    `• _${prefix}addbadword <pattern>_\n` +
    `• _${prefix}delbadword <pattern>_\n` +
    `• _${prefix}antibadword exempt @user_\n` +
    `• _${prefix}antibadword exceptions_\n\n` +
    `> 💡 _Patterns: *bad* = wildcard, "bad word" = phrase, bad = simple. Matching is case-insensitive._`
  );
}

// Button handlers
onButton('admin:antibadword:on', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  const config = require('../../config');
  const settings = database.getGroupSettings(from);
  const seeded = [...(settings.badwords || [])];
  const defaults = config.defaultBadwords || [];
  for (const w of defaults) { if (!seeded.includes(w)) seeded.push(w); }
  database.updateGroupSettings(from, { antibadword: true, badwords: seeded });
  await sock.sendMessage(from, {
    text: `✅ *ANTIBADWORD ON*\n\n_Bad word filter switched on with ${seeded.length} patterns_`,
  }, { quoted: msg });
});

onButton('admin:antibadword:off', async (sock, msg, from) => {
  if (!from.endsWith('@g.us')) return;
  const database = require('../../database');
  database.updateGroupSettings(from, { antibadword: false });
  await sock.sendMessage(from, {
    text: `✅ *ANTIBADWORD OFF*\n\n_Bad word filter disabled_`,
  }, { quoted: msg });
});
