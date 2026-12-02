/**
 * Warn Command - Warn a user
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');

module.exports = {
  name: 'warn',
  reactions: { received: '⚠️', done: '🛑' },
  aliases: ['warning'],
  category: 'admin',
  description: 'Warn a user',
  usage: '.warn @user <reason>',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,
  async execute(sock, msg, args, extra) {
    const prefix = config.prefix || '.';
    try {
      let target;
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];

      if (mentioned && mentioned.length > 0) {
        target = mentioned[0];
      } else if (ctx?.participant && ctx.stanzaId && ctx.quotedMessage) {
        target = ctx.participant;
      } else {
        const { openPicker } = require('../../utils/memberPicker');
        if (await openPicker(sock, msg, extra.from, 'warn', { groupMetadata: extra.groupMetadata })) return;
        extra.fail();
        return extra.reply(
          `❌ *ERROR*\n\n` +
          `Tag, reply, or drop a number\n\n` +
          `Usage:\n` +
          `• ${prefix}warn @user breaking rules\n` +
          `• Reply with ${prefix}warn <reason>`
        );
      }

      // ── Check if target is in the group ──────────────────
      const meta = await sock.groupMetadata(extra.from).catch(() => null);
      if (meta && meta.participants) {
        const isInGroup = meta.participants.some(
          p => p.id === target || p.lid === target
        );
        if (!isInGroup) {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\n` +
            `${mention(target)} isn't in this group`
          );
        }
      }

      const reason = args.slice(mentioned.length > 0 ? 1 : 0).join(' ') || 'No reason specified';

      // Cannot warn admins — prefer the fresh null-guarded metadata fetch
      const foundParticipant = (meta || extra.groupMetadata)?.participants?.find(
        p => (p.id === target || p.lid === target) && (p.admin === 'admin' || p.admin === 'superadmin')
      );

      if (foundParticipant) {
        return extra.reply(
          `🚫 ERROR\n\n` +
          `Can't warn an admin`
        );
      }

      const warnings = database.addWarning(extra.from, target, reason, extra.sender);
      const remaining = config.maxWarnings - warnings.count;

      let text =
        `⚠️ WARNING ${warnings.count}/${config.maxWarnings}\n\n` +
        `👤 ${mention(target)}\n` +
        `📝 *Reason:* ${reason}\n`;

      if (warnings.count >= config.maxWarnings) {
        // Owner-protected members can't be warn-kicked — only KAMI kicks them
        // (independent of isBotAdmin: a protected member must never reach the
        // "getting removed" path, kick or no kick)
        const { buildComparableIds } = require('../../utils/jidHelper');
        const isProtectedMember = [target, ...buildComparableIds(target)]
          .some(v => database.isOwnerProtected(extra.from, v));
        if (isProtectedMember) {
          text += `🛡️ *PROTECTED* — only KAMI kicks them, hey`;
          await sock.sendMessage(extra.from, {
            text,
            mentions: [target]
          }, { quoted: msg });
          return;
        }

        text += `❌ *MAX WARNINGS HIT*\n\n`;
        text += `${mention(target)} is getting removed from the group`;

        await sock.sendMessage(extra.from, {
          text,
          mentions: [target]
        }, { quoted: msg });

        if (extra.isBotAdmin) {
          try {
            // Mark as bot-initiated so handler.js skips member protection (prevents re-add loop)
            const handler = require('../../handler');
            handler._botKicked.add(target);
            setTimeout(() => handler._botKicked.delete(target), 5000);

            // Honest kick — a 403 status return used to report ✅ KICKED
            const { groupAction } = require('../../utils/groupActions');
            const { buildComparableIds: bci } = require('../../utils/jidHelper');
            const kickOutcome = await groupAction(sock, extra.from, [target, ...bci(target)], 'remove');
            if (!kickOutcome.ok) {
              extra.fail();
              return await sock.sendMessage(extra.from, {
                text:
                  `❌ *ERROR*\n\n` +
                  `Couldn't kick — ${kickOutcome.error || 'not admin / not in group'}\n\n` +
                  `_They hit the warning limit — kick them manually, shame_`,
                mentions: [target]
              }, { quoted: msg });
            }
            await sock.sendMessage(extra.from, {
              text:
                `✅ *SUCCESS*\n\n` +
                `🔨 KICKED\n\n` +
                `${mention(target)} is out — too many warnings\n\n` +
                `_${voice.react('ok')}_`,
              mentions: [target]
            }, { quoted: msg });
          } catch (e) {
            extra.fail();
            await extra.reply(
              `❌ *ERROR*\n\n` +
              `Couldn't remove them — check if I'm admin`
            );
          }
          database.clearWarnings(extra.from, target);
        }
      } else {
        text += `⚠️ *${remaining} more ${remaining === 1 ? 'strike' : 'strikes'} and you're out*`;

        await sendButtons(sock, extra.from, {
          text,
          footer: `${remaining} strikes left`,
          mentions: [target],
          buttons: [
            { id: `admin:undowarn:${target.split(':')[0]}`, text: '↩️ Undo Warning' },
            { id: `admin:kick:${target.split(':')[0]}`, text: '🔨 Kick Now' },
          ],
        }, { quoted: msg });
      }

    } catch (error) {
      console.error('[WARN] Error:', error);
      extra.fail();
      await extra.reply(
        `❌ *ERROR*\n\n` +
        `Couldn't warn — ${error.message || 'Unknown error'}`
      );
    }
  }
};

// Button handlers
onButton('admin:undowarn', async (sock, msg, from, sender, btnId) => {
  const target = btnId.replace('admin:undowarn:', '');
  if (!target) return;
  try {
    const database = require('../../database');
    database.removeWarning(from, target);
    await sock.sendMessage(from, {
      text:
        `✅ *SUCCESS*\n\n` +
        `↩️ WARNING REMOVED\n\n` +
        `${mention(target)} is cleared of their last warning\n\n` +
        `_${voice.react('ok')}_`,
      mentions: [target],
    }, { quoted: msg });
  } catch (e) {
    console.error('[UNDOWARN] Error:', e.message);
    await sock.sendMessage(from, {
      text:
        `❌ *ERROR*\n\n` +
        `Couldn't remove warning — ${e.message || 'Unknown error'}`,
    }, { quoted: msg });
  }
});

onButton('admin:kick', async (sock, msg, from, sender, btnId) => {
  const target = btnId.replace('admin:kick:', '');
  if (!target) return;

  // Check if target is still in the group
  try {
    const meta = await sock.groupMetadata(from).catch(() => null);
    if (meta && meta.participants) {
      const isInGroup = meta.participants.some(
        p => p.id === target || p.lid === target
      );
      if (!isInGroup) {
        return await sock.sendMessage(from, {
          text:
            `❌ *ERROR*\n\n` +
            `${mention(target)} isn't in this group`,
          mentions: [target],
        }, { quoted: msg });
      }
    }

    // Owner-protected members can only be kicked by KAMI
    const database = require('../../database');
    const { buildComparableIds } = require('../../utils/jidHelper');
    const isProtectedMember = [target, ...buildComparableIds(target)]
      .some(v => database.isOwnerProtected(from, v));
    if (isProtectedMember) {
      return await sock.sendMessage(from, {
        text:
          `🛡️ *PROTECTED* 💪\n\n` +
          `${mention(target)} was added by KAMI personally\n\n` +
          `Only KAMI kicks them, hey`,
        mentions: [target],
      }, { quoted: msg });
    }

    // Mark as bot-initiated so handler.js skips member protection (prevents re-add loop)
    const handler = require('../../handler');
    handler._botKicked.add(target);
    setTimeout(() => handler._botKicked.delete(target), 5000);

    // Honest kick — status codes checked
    const { groupAction } = require('../../utils/groupActions');
    const { buildComparableIds: bci2 } = require('../../utils/jidHelper');
    const kickOutcome = await groupAction(sock, from, [target, ...bci2(target)], 'remove');
    if (!kickOutcome.ok) {
      return await sock.sendMessage(from, {
        text:
          `❌ *ERROR*\n\n` +
          `Couldn't kick — ${kickOutcome.error || 'not admin / not in group'}`,
      }, { quoted: msg });
    }
    await sock.sendMessage(from, {
      text:
        `✅ *SUCCESS*\n\n` +
        `🔨 KICKED\n\n` +
        `${mention(target)} is out of the group now\n\n` +
        `_${voice.react('ok')}_`,
      mentions: [target],
    }, { quoted: msg });
    database.clearWarnings(from, target);
  } catch (e) {
    console.error('[KICK BTN] Error:', e.message);
    await sock.sendMessage(from, {
      text:
        `❌ *ERROR*\n\n` +
        `Couldn't kick — ${e.message || 'Unknown error'}`,
    }, { quoted: msg });
  }
});
