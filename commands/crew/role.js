/**
 * Crew Role Command — Set custom role
 * Supports: @mention OR phone number
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { resolveUser } = require('./crewHelpers');
const { isPersonInCrewGroup } = require('../../utils/crewGuard');

module.exports = {
  subName: 'role',
  name: null,
  aliases: ['setrole'],
  category: 'crew',
  description: 'Set a custom role for a member',
  usage: '.crew role @user|number <role>',
  groupOnly: true,
  ownerOnly: true,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];
      const resolved = resolveUser(args, mentioned, ctx);

      if (!resolved.jid) {
        return extra.reply(
          `❌ *ERROR*\n\nTag someone or drop a number\n\nUsage: ${prefix}crew role @user|number <role>`
        );
      }

      const target = resolved.jid;

      // Look up with PN + LID variant handling
      const member = database.getCrewMemberAnyVariant(extra.from, target);
      if (!member) {
        // Stale DB entry possible — verify real-time group presence
        const actuallyInGroup = await isPersonInCrewGroup(sock, extra.from, target);
        if (!actuallyInGroup) {
          try { database.removeCrewMember(extra.from, target); } catch (e) {}
          try { database.flushCrew(); } catch (e) {}
        }
        return extra.reply(`❌ *ERROR*\n\n${mention(target)} isn't in this crew, hey`);
      }

      // Verify they're actually in the WhatsApp group right now — a stale crew
      // DB entry must not block a role change.
      const actuallyInGroup = await isPersonInCrewGroup(sock, extra.from, target);
      if (!actuallyInGroup) {
        console.log(`[CREW ROLE] clearing stale crew entry for ${target} in ${extra.from} (not in group)`);
        try { database.removeCrewMember(extra.from, target); } catch (e) {}
        try { database.flushCrew(); } catch (e) {}
        return extra.reply(`❌ *ERROR*\n\n${mention(target)} isn't in this crew, hey`);
      }

      const newRole = resolved.args.join(' ').trim().toLowerCase();
      if (!newRole) {
        return extra.reply(`❌ *ERROR*\n\nGive me a role name`);
      }

      const oldRole = member.role;
      database.updateCrewMember(extra.from, target, { ...member, role: newRole });
      const ownerVIP = extra.isOwnerMentioned;

      await sock.sendMessage(extra.from, {
        text:
          `✅ *SUCCESS*\n\n` +
          (ownerVIP
            ? `👑 THE BOSS HAS SPOKEN 👑\n\n`
            : `🏷️ ROLE UPDATED\n\n`) +
          `${mention(target)}\n\n` +
          `${oldRole} → ${bold(newRole)}` +
          (ownerVIP ? `\n\n_The owner personally set this role._ 👑` : ''),
        mentions: [target],
      }, { quoted: msg });

    } catch (error) {
      console.error('Crew role error:', error);
      await extra.reply(`❌ *ERROR*\n\n${voice.openErr()} — couldn't set the role`);
    }
  },
};
