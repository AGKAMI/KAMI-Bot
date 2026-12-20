/**
 * Kick Command — Remove mentioned or replied users from the group
 * Protection: owner-added/promoted members can't be kicked by others
 */

const database = require('../../database');
const config = require('../../config');
const { pick, SLANG, mention, voice } = require('../../utils/format');
const { sendButtons, onButton } = require('../../utils/buttonHelper');
const { ownerDmTargets } = require('../../utils/jidHelper');

// Lazy require to avoid circular dependency (kick.js ↔ handler.js via commandLoader)
function getHandler() {
  return require('../../handler');
}

function getOwnerJid(sock) {
  const botId = sock.user?.id || '';
  const botNum = botId.includes(':') ? botId.split(':')[0] : botId.split('@')[0];
  // ownerDmTargets() resolves the LOCAL-form config numbers to real jids —
  // building `${ownerNum}@s.whatsapp.net` produced an invalid jid, so every
  // one of these protection DMs died silently in the caller's catch.
  const targets = ownerDmTargets().filter(t => !botNum || !t.startsWith(botNum));
  return targets[0] || null;
}

module.exports = {
  name: 'kick',
  reactions: { received: '🦶', done: '👋' },
  aliases: ['remove'],
  category: 'admin',
  description: 'Kick the tagged or replied members out',
  usage: '.kick @user',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,

  async execute(sock, msg, args, extra) {
    try {
      const chatId = extra.from;
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];
      let usersToKick = [];

      if (mentioned && mentioned.length > 0) {
        usersToKick = mentioned;
      } else if (ctx?.participant && ctx.stanzaId && ctx.quotedMessage) {
        usersToKick = [ctx.participant];
      }

      if (usersToKick.length === 0) {
        const { openPicker } = require('../../utils/memberPicker');
        if (await openPicker(sock, msg, extra.from, 'kick', { groupMetadata: extra.groupMetadata })) return;
        extra.fail();
        return extra.reply(
          `❌ *ERROR*\n\n` +
          `Tag or reply to the person you want gone`
        );
      }

      // ── Check if target is actually in the group ──────────
      const meta = await sock.groupMetadata(chatId).catch(() => null);
      if (meta && meta.participants) {
        for (const target of usersToKick) {
          const isInGroup = meta.participants.some(
            p => p.id === target || p.lid === target
          );
          if (!isInGroup) {
            extra.fail();
            return extra.reply(
              `❌ *ERROR*\n\n` +
              `${mention(target)} isn't in this group\n\n` +
              `Can't kick someone who isn't here, hey`
            );
          }
        }
      }

      // ── Self-kick prevention ──────────────────────────────
      const botId = sock.user?.id || '';
      const botPhoneNumber = botId.includes(':')
        ? botId.split(':')[0]
        : botId.includes('@')
          ? botId.split('@')[0]
          : botId;

      const isTryingToKickBot = usersToKick.some(
        (userId) => userId.split(':')[0].split('@')[0] === botPhoneNumber
      );

      if (isTryingToKickBot) {
        extra.fail();
        return extra.reply(`❌ *ERROR*\n\nCan't kick myself`);
      }

      // ── Owner Kick Protection ────────────────────────────
      // Nobody can kick the owner via .kick command
      if (!extra.isOwner) {
        for (const target of usersToKick) {
          const targetNum = target.split(':')[0].split('@')[0].replace(/\D/g, '');
          const isTargetOwner = (config.ownerNumber || []).some(n => {
            const ownerNum = n.replace(/\D/g, '');
            return targetNum === ownerNum;
          });
          if (isTargetOwner) {
            await sock.sendMessage(chatId, {
              text:
                `🚫 *YOH THE AUDACITY* 💀\n\n` +
                `${mention(extra.sender)} — you really tried to kick KAMI?? yoh\n\n` +
                `No way you tryna kick the owner, bru 😭\n` +
                `Don't act like a laaitie man, ${voice.tag('neutral')}`,
              mentions: [extra.sender],
            }, { quoted: msg });
            return;
          }
        }
      }

      // ── Owner protection check — two-strike ──────────────
      if (!extra.isOwner) {
        const { buildComparableIds } = require('../../utils/jidHelper');
        for (const target of usersToKick) {
          const isProtected = database.isOwnerProtected(chatId, target)
            || buildComparableIds(target).some(v => database.isOwnerProtected(chatId, v));
          if (isProtected) {
            const ownerJid = getOwnerJid(sock);
            const attempts = database.incrementKickAttempts(chatId, target, extra.sender);

            if (attempts >= 4) {
              // Three DM warnings first; demote only on the next (4th) attempt. Honest: only claim it
              // when WhatsApp confirms status 200 (a refused demote resolves
              // without throwing and used to report "got demoted 💀").
              const { groupAction } = require('../../utils/groupActions');
              const violatorDemote = await groupAction(
                sock, chatId,
                [extra.sender, ...buildComparableIds(extra.sender)], 'demote'
              );
              if (violatorDemote.ok) database.resetKickAttempts(chatId, target, extra.sender);
              database.logProtection({
                action: 'kick',
                target: target,
                targetName: null,
                triggeredBy: extra.sender,
                group: chatId,
                result: violatorDemote.ok ? 'demoted-violator' : 'demote-failed',
              });

              if (!violatorDemote.ok) {
                await sock.sendMessage(chatId, {
                  text:
                    `🚨 *CAUGHT IN 4K* 💀\n\n` +
                    `${mention(extra.sender)} tried again to kick ${mention(target)}, bru\n\n` +
                    `I couldn't demote them this time (${violatorDemote.error || 'not allowed'}) — ` +
                    `KAMI, check my admin status hey`,
                  mentions: [extra.sender, target],
                }, { quoted: msg });
                return;
              }

              // Group — show who's boss
              await sock.sendMessage(chatId, {
                text:
                  `🚨 *CAUGHT IN 4K* 📸\n\n` +
                  `${mention(extra.sender)} got demoted 💀\n` +
                  `Kept trying to kick ${mention(target)}, bru\n\n` +
                  `_KAMI-Bot doesn't play_ 👑`,
                mentions: ownerJid
                  ? [target, extra.sender, ownerJid]
                  : [target, extra.sender],
              }, { quoted: msg });

              // DM victim
              try {
                await sock.sendMessage(target, {
                  text:
                    `🛡️ *SORTED* 💪\n\n` +
                    `${mention(extra.sender)} kept trying to kick you hey 💀\n` +
                    `They got demoted for it\n` +
                    `You're not going anywhere\n\n` +
                    `${voice.say('protected')}`,
                  mentions: [extra.sender],
                });
              } catch (e) {}

              // DM violator
              try {
                await sock.sendMessage(extra.sender, {
                  text:
                    `🚨 *YOU GOT DEMOTED* 💀\n\n` +
                    `Kept trying to kick KAMI's person, bru\n` +
                    `Now you're regular\n\n` +
                    `Yoh you really didn't listen the first time tho 😭\n` +
                    `_Should've left it alone_`,
                });
              } catch (e) {}

              // DM owner
              for (const oJid of ownerDmTargets()) {
              try {
                await sock.sendMessage(oJid, {
                    text:
                      `🛡️ *KICK PROTECTION* 💀\n\n` +
                      `${mention(extra.sender)} tried kicking ${mention(target)} twice, bru\n` +
                      `They got demoted for it\n\n` +
                      `${voice.say('protected')}`,
                    mentions: [target, extra.sender],
                  });
                } catch (e) {}
              }

              return;
            }

            // Attempts 1–3 — send a private warning and block the kick.
            // The 4th attempt reaches the demotion branch above.
            // Block — group message
            await sock.sendMessage(chatId, {
              text:
                `🚫 *NAH BRU* 💀\n\n` +
                `⚠️ Warning ${attempts}/3\n` +
                `${mention(extra.sender)} — you really thought you could kick ${mention(target)}?? yoh\n\n` +
                (ownerJid
                  ? `That's ${mention(ownerJid)}'s person wena 💀\n`
                  : `That's KAMI's person wena 💀\n`) +
                `Only KAMI-Bot decides who stays and who goes, boet\n\n` +
                `${voice.say('tease')}`,
              mentions: ownerJid
                ? [target, extra.sender, ownerJid]
                : [target, extra.sender],
            }, { quoted: msg });

            // DM victim
            try {
              await sock.sendMessage(target, {
                text:
                  `🛡️ *YOU GOOD* 💪\n\n` +
                  `${mention(extra.sender)} tried kicking you hey 💀\n` +
                  `Sorted — you ain't going anywhere\n\n` +
                  `${voice.say('protected')}`,
                mentions: [extra.sender],
              });
            } catch (e) {}

            // DM violator
            try {
              await sock.sendMessage(extra.sender, {
                text:
                  `🚫 *WARNING ${attempts}/3* 💀\n\n` +
                  `You tried kicking someone KAMI protected. The kick was blocked.\n\n` +
                  (attempts < 3
                    ? `This is warning ${attempts} of 3. One more warning and you'll be demoted.`
                    : `This is your third warning. One more attempt and you'll be demoted.`),
              });
            } catch (e) {}

            // Log protection event
            database.logProtection({
              action: 'kick',
              target: target,
              targetName: null,
              triggeredBy: extra.sender,
              group: chatId,
              result: 'blocked',
            });

            // DM owner
            for (const oJid of ownerDmTargets()) {
              try {
                await sock.sendMessage(oJid, {
                  text:
                    `🛡️ *PROTECTION* 💀\n\n` +
                    `${mention(extra.sender)} tried kicking ${mention(target)}\n` +
                    `Blocked — they really thought they could tho 😭\n\n` +
                    `${voice.say('tease')}`,
                  mentions: [target, extra.sender],
                });
              } catch (e) {}
            }

            return;
          }
        }
      }

      // ── Safe to kick ─────────────────────────────────────
      // Mark targets so handler protection doesn't re-add them
      const handler = getHandler();
      for (const t of usersToKick) handler._botKicked.add(t);
      setTimeout(() => {
        for (const t of usersToKick) handler._botKicked.delete(t);
      }, 5000);

      // Owner kick = ban — only the owner can re-add them afterwards.
      // Also clear stale protection entries (deliberate removal).
      const { buildComparableIds } = require('../../utils/jidHelper');
      if (extra.isOwner) {
        for (const t of usersToKick) {
          database.banMember(chatId, t, extra.sender);
          for (const v of [t, ...buildComparableIds(t)]) {
            database.removeOwnerAddedMember(chatId, v);
            database.removeOwnerPromotedAdmin(chatId, v);
          }
        }
      }

      // Honest kick — per-participant status codes; a failed kick (bot
      // not admin, unknown participant) used to still report ✅ KICKED
      const { groupAction } = require('../../utils/groupActions');
      const kickResults = [];
      for (const t of usersToKick) {
        const r = await groupAction(sock, chatId, [t, ...buildComparableIds(t)], 'remove');
        kickResults.push({ jid: t, ...r });
      }
      const kickedOk = kickResults.filter(r => r.ok && !r.alreadyDone);
      const alreadyGone = kickResults.filter(r => r.ok && r.alreadyDone);
      const kickFailed = kickResults.filter(r => !r.ok);

      const usernames = kickResults.map((r) => mention(r.jid));
      const primaryTarget = usersToKick[0];
      const kickVerdict = kickFailed.length === 0 ? '✅ SUCCESS' : (kickedOk.length || alreadyGone.length ? '⚠️ PARTIAL' : '❌ FAILED');
      const kickHeadline = kickFailed.length === 0
        ? `🔨 KICKED`
        : `${kickedOk.length || alreadyGone.length ? 'SOME KICKED — SOME FAILED' : 'KICK FAILED'}`;
      await sendButtons(sock, chatId, {
        text:
          `${kickVerdict}\n\n` +
          `${kickHeadline}\n\n` +
          `${usernames.join(', ')}\n\n` +
          (kickFailed.length
            ? `⚠️ _Couldn't kick: ${kickFailed.map(r => mention(r.jid)).join(', ')} — ${kickFailed[0].error || 'not admin / not in group'}_\n\n`
            : '') +
          (alreadyGone.length
            ? `ℹ️ _${alreadyGone.length} weren't in the group anymore_\n\n`
            : '') +
          ((extra.isOwner && (kickedOk.length || alreadyGone.length))
            ? `🚫 *Banned from re-adding* — only you can bring them back, ${voice.tag('neutral')}\n\n`
            : '') +
          `_${voice.react('ok')}_`,
        mentions: kickResults.map(r => r.jid),
        footer: 'Kick Management',
        buttons: [
          { id: `admin:readd:${primaryTarget.split(':')[0]}`, text: '🔄 Re-add User' },
        ],
      }, { quoted: msg });

    } catch (error) {
      console.error('Kick command error:', error);
      const reason = error?.message || error?.output?.payload?.message || 'Unknown error';
      extra.fail();
      await extra.reply(`❌ *ERROR*\n\nCouldn't kick — ${reason}`);
    }
  },
};

// Button handlers
onButton('admin:readd', async (sock, msg, from, sender, btnId) => {
  const target = btnId.replace('admin:readd:', '');
  if (!target) return;

  // Permission check — only group admins or owner can re-add
  try {
    const meta = await sock.groupMetadata(from).catch(() => null);
    if (meta && meta.participants) {
      const clickerIsAdmin = meta.participants.some(
        p => (p.id === sender || p.lid === sender) && (p.admin === 'admin' || p.admin === 'superadmin')
      );
      const clickerIsOwner = (config.ownerNumber || []).some(n => sender.includes(n));
      if (!clickerIsAdmin && !clickerIsOwner) {
        return await sock.sendMessage(from, {
          text: `❌ *ADMIN ONLY*\n\nOnly group admins can re-add members, shame.`,
          mentions: [sender],
        }, { quoted: msg });
      }
    }
  } catch (e) {
    console.error('[READD] permission check failed:', e.message);
  }

  const { buildComparableIds, normalizeJidWithLid } = require('../../utils/jidHelper');

  // ── Ban check — owner-kicked members: only owner may re-add ──
  const clickerIsOwner = (config.ownerNumber || []).some(n =>
    sender.split(':')[0].split('@')[0].replace(/\D/g, '') === n.replace(/\D/g, '')
  );
  const isBannedTarget = [target, ...buildComparableIds(target)]
    .some(v => database.isBanned(from, v));
  if (isBannedTarget && !clickerIsOwner) {
    return await sock.sendMessage(from, {
      text:
        `🚫 *NAH BRU* 💀\n\n` +
        `${mention(target)} was kicked by KAMI personally\n\n` +
        `Only KAMI can bring them back, boet — don't even try ${voice.tag('tease')}`,
      mentions: [target],
    }, { quoted: msg });
  }
  // Owner re-adding a banned member — lift the ban BEFORE the add so the
  // group-participants event doesn't race and kick them straight back out
  if (isBannedTarget && clickerIsOwner) {
    for (const v of [target, ...buildComparableIds(target)]) {
      try { database.unbanMember(from, v); } catch (e) {}
    }
  }

  // Check if already in the group
  try {
    const meta = await sock.groupMetadata(from).catch(() => null);
    if (meta && meta.participants) {
      const isInGroup = meta.participants.some(
        p => p.id === target || p.lid === target
      );
      if (isInGroup) {
        return await sock.sendMessage(from, {
          text:
            `❌ *ERROR*\n\n` +
            `${mention(target)} is already in the group, ne, ne`,
          mentions: [target],
        }, { quoted: msg });
      }
    }

    // Build list of JIDs to try — same approach as !add (prefer @s.whatsapp.net)
    const candidateJids = [];

    // 1. Strip device suffix: 27683993925:0@s.whatsapp.net → 27683993925@s.whatsapp.net
    const stripped = target.replace(/:\d+@/, '@');
    if (stripped !== target) candidateJids.push(stripped);

    // 2. LID → PN mapping via normalizeJidWithLid
    const resolved = normalizeJidWithLid(target);
    if (resolved && resolved !== target && resolved !== stripped) candidateJids.push(resolved);

    // 3. All buildComparableIds variants
    for (const v of buildComparableIds(target)) {
      if (!candidateJids.includes(v)) candidateJids.push(v);
    }

    // 4. Original as last resort
    candidateJids.push(target);

    let added = false;
    let lastErr = '';
    // Honest status codes — a 403 return used to count as re-added
    const { groupAction } = require('../../utils/groupActions');
    const readdOutcome = await groupAction(sock, from, candidateJids, 'add');
    added = readdOutcome.ok;
    if (!added) lastErr = readdOutcome.error || 'unknown';

    if (!added) {
      return await sock.sendMessage(from, {
        text: `❌ *ERROR*\n\nCouldn't re-add — ${lastErr}`,
      }, { quoted: msg });
    }

    // Owner re-added a banned member — restore protection (ban lifted above)
    if (isBannedTarget && clickerIsOwner) {
      database.addOwnerAddedMember(from, target, sender);
    }

    await sock.sendMessage(from, {
      text:
        `✅ *SUCCESS*\n\n` +
        `🔄 RE-ADDED\n\n` +
        `${mention(target)} is back in the group\n\n` +
        (isBannedTarget && clickerIsOwner
          ? `_Ban lifted — they're protected again, ${voice.tag('neutral')}_\n\n`
          : '') +
        `_${voice.react('ok')}_`,
      mentions: [target],
    }, { quoted: msg });
  } catch (e) {
    console.error('[READD BTN] Error:', e.message);
    await sock.sendMessage(from, {
      text:
        `❌ *ERROR*\n\n` +
        `Couldn't re-add — ${e.message || 'Unknown error'}`,
    }, { quoted: msg });
  }
});
