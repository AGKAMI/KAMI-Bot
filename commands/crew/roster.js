/**
 * Roster — Show all members with activity stats
 * Usage: .crew roster
 */

const database = require('../../database');
const config = require('../../config');
const { pick, SLANG, mention } = require('../../utils/format');
const { getTeamDisplayName, getRoleEmoji } = require('../../utils/teamName');

module.exports = {
  name: 'roster',
  reactions: { received: '📋', done: '👥' },
  // No 'members' alias — general/members.js owns it. Registering it here too
  // made one of the two commands silently unreachable (commandLoader logs the
  // override; whichever file loads last wins, so `!members` was a coin flip).
  aliases: [],
  description: 'Show every crew member with activity stats',
  usage: '.crew roster',
  isCrew: true,

  execute: async (sock, msg, args, extra) => {
    const { from, isGroup } = extra;
    const prefix = config.prefix;

    if (!isGroup) {
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\nGroups only, this one`);
    }

    // Check config.crewTeams for team JIDs
    const crewConfig = config.crewTeams || {};
    let teamKey = Object.keys(crewConfig).find(
      k => crewConfig[k]?.jid === from
    );

    // Fallback: check database teamMap — values are {jid, name} objects
    // (the old `teamMap[k] === from` compared an object to a string, so
    // teamMap-only groups were always told "isn't a crew team")
    if (!teamKey) {
      const teamData = database.getCrew();
      teamKey = Object.keys(teamData.teamMap || {}).find(
        k => (teamData.teamMap[k]?.jid || teamData.teamMap[k]) === from
      );
    }
    if (!teamKey) {
      extra.fail();
      return extra.reply(`❌ *ERROR*\n\nThis group isn't a crew team, shame`);
    }

    const allActivity = database.getGroupMemberActivity(from);
    const memberList = Object.entries(allActivity);

    const meta = await sock.groupMetadata(from).catch(() => null);
    const teamName = getTeamDisplayName(teamKey, meta?.subject);

    if (memberList.length === 0) {
      return extra.reply(
        `📋 ROSTER\n\n` +
        `No members in ${teamName} yet, shame`
      );
    }

    // Sort by role hierarchy then by messages
    const roles = database.getCustomRoles(from);
    memberList.sort((a, b) => {
      const aRole = roles.indexOf(a[1].role);
      const bRole = roles.indexOf(b[1].role);
      if (aRole !== bRole) return aRole - bRole;
      return (b[1].totalMessages || 0) - (a[1].totalMessages || 0);
    });

    let text =
      `📋 *${teamName} ROSTER*\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `👥 *${memberList.length} members*\n\n`;

    const mentions = [];
    let currentRole = null;

    for (const [jid, data] of memberList) {
      // Show cached display name — never raw jid/lid digits
      const label = mention(jid);

      // Role header
      if (data.role !== currentRole) {
        currentRole = data.role;
        text += `\n${getRoleEmoji(data.role, roles)} *${data.role.toUpperCase()}*\n`;
      }

      // Status indicator
      const inactiveDays = data.lastActive
        ? Math.floor((Date.now() - data.lastActive) / (24 * 60 * 60 * 1000))
        : null;
      const status = inactiveDays === null ? '🔴'
        : inactiveDays > 30 ? '🔴'
        : inactiveDays > 7 ? '🟡'
        : '🟢';

      text += `${status} ${label} — 💬${data.totalMessages || 0} 📅${data.daysActive || 0}d\n`;
      mentions.push(jid);
    }

    // Summary
    const active = memberList.filter(([, d]) => {
      if (!d.lastActive) return false;
      return (Date.now() - d.lastActive) <= (7 * 24 * 60 * 60 * 1000);
    }).length;
    const inactive = memberList.filter(([, d]) => {
      if (!d.lastActive) return true;
      return (Date.now() - d.lastActive) > (30 * 24 * 60 * 60 * 1000);
    }).length;

    text +=
      `\n───────────────\n` +
      `🟢 Active (7d): *${active}*\n` +
      `🔴 Inactive (30d): *${inactive}*\n\n` +
      `💪 _Use \`${prefix}crew stats @user\` for detailed stats_`;

    // Roster management — one tap opens a member picker for that action
    const { sendButtons } = require('../../utils/buttonHelper');
    return sendButtons(sock, extra.from, {
      text,
      footer: `${teamName} · ${memberList.length} members`,
      mentions,
      buttons: [
        { id: 'crewroster:promote', text: '⬆️ Promote member' },
        { id: 'crewroster:demote', text: '⬇️ Demote member' },
        { id: 'crewroster:delroster', text: '➖ Remove from roster' },
      ],
    }, { quoted: msg });
  },
};

// ── Roster manage buttons → member picker for the chosen action ──
// Admin-gated at the router: forged taps bounce before the picker opens.
const { onButton, requireAdmin } = require('../../utils/buttonHelper');
requireAdmin('crewroster');
for (const action of ['promote', 'demote', 'delroster']) {
  onButton(`crewroster:${action}`, async (sock, msg, from, sender) => {
    try {
      const { openPicker } = require('../../utils/memberPicker');
      await openPicker(sock, msg, from, action, { backId: 'crewroster:back' });
    } catch (e) {
      console.error(`[ROSTER] picker (${action}) failed:`, e.message);
    }
  });
}
onButton('crewroster:back', async (sock, msg, from) => {
  // Back from a picker — re-run the roster view
  try {
    const { loadCommands } = require('../../utils/commandLoader');
    const crewCmd = loadCommands().get('crew');
    if (crewCmd) await crewCmd.execute(sock, msg, ['roster'], {
      from, sender: msg.key.participant || from, isGroup: true, groupMetadata: null,
      isOwner: false, isAdmin: async () => true, isBotAdmin: async () => false, isMod: () => false,
      reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
      fail: () => {},
    });
  } catch (e) {
    console.error('[ROSTER] back failed:', e.message);
  }
});
