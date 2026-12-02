/**
 * Crew Promote Command — Promote member
 * Supports: @mention OR phone number
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { resolveUser } = require('./crewHelpers');
const { getRoleEmoji } = require('../../utils/teamName');
const { isPersonInCrewGroup } = require('../../utils/crewGuard');

module.exports = {
  subName: 'promote',
  name: null,
  aliases: ['up'],
  category: 'crew',
  description: 'Promote a member to a higher role',
  usage: '.crew promote @user|number <role>',
  groupOnly: false,
  adminOnly: true,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];
      const resolved = resolveUser(args, mentioned, ctx);

      if (!resolved.jid) {
        return extra.reply(
          `❌ *ERROR*\n\nTag someone or drop a number\n\nUsage: \`${prefix}crew promote @user|number <role>\``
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
      // DB entry must not block promotion.
      const actuallyInGroup = await isPersonInCrewGroup(sock, extra.from, target);
      if (!actuallyInGroup) {
        console.log(`[CREW PROMOTE] clearing stale crew entry for ${target} in ${extra.from} (not in group)`);
        try { database.removeCrewMember(extra.from, target); } catch (e) {}
        try { database.flushCrew(); } catch (e) {}
        return extra.reply(`❌ *ERROR*\n\n${mention(target)} isn't in this crew, hey`);
      }

      // Get custom roles for this group
      const validRoles = database.getCustomRoles(extra.from);

      // Find the role from args — look for a valid role word
      let newRole = null;
      for (const arg of resolved.args) {
        const lower = arg.toLowerCase();
        if (validRoles.includes(lower)) {
          newRole = lower;
          break;
        }
      }
      if (!newRole) {
        return extra.reply(
          `❌ *ERROR*\n\nGive a valid role\n\n` +
          `Valid roles:\n${validRoles.map(r => `• ${r}`).join('\n')}`
        );
      }

      const oldRole = member.role;

      // Prevent promoting to same role
      if (newRole === oldRole) {
        return extra.reply(`❌ *ERROR*\n\n${mention(target)} is already *${newRole}*`);
      }

      // Prevent promoting to a lower role (that's a demote)
      const oldIdx = validRoles.indexOf(oldRole);
      const newIdx = validRoles.indexOf(newRole);
      if (newIdx < oldIdx) {
        return extra.reply(
          `❌ *ERROR*\n\n${mention(target)} is already *${oldRole}* — ` +
          `that's higher than *${newRole}*\n\nUse \`${prefix}crew demote\` to move them down`
        );
      }

      // Prevent promoting past the top rank
      if (newIdx === validRoles.length - 1 && oldIdx === validRoles.length - 1) {
        return extra.reply(`❌ *ERROR*\n\n${mention(target)} is already at the *highest rank*, ne`);
      }

      database.updateCrewMember(extra.from, target, { ...member, role: newRole });
      const ownerVIP = extra.isOwnerMentioned;

      await sock.sendMessage(extra.from, {
        text:
          `✅ *SUCCESS*\n\n` +
          (ownerVIP
            ? `👑 THE BOSS HAS SPOKEN 👑\n\n`
            : `⬆️ PROMOTED\n\n`) +
          `${mention(target)}\n\n` +
          `${getRoleEmoji(oldRole, validRoles)} ${oldRole} → ${getRoleEmoji(newRole, validRoles)} ${bold(newRole)}` +
          (ownerVIP ? `\n\n_The owner personally promoted this one._ 👑` : ''),
        mentions: [target],
      }, { quoted: msg });

    } catch (error) {
      console.error('Crew promote error:', error);
      await extra.reply(`❌ *ERROR*\n\n${voice.openErr()} — couldn't promote`);
    }
  },
};
