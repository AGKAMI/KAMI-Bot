/**
 * Crew History Command — owner views processed applications (accepted/denied/expired/cancelled).
 * Usage: .crew history [team]
 * Owner-only. Shows recent processed apps with admin + timestamp.
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { getTeamDisplayName } = require('../../utils/teamName');
const { TEAMS } = require('./crewForms');
const { fmtDateTime } = require('../../utils/sast');

const ACTION_EMOJI = {
  'accepted': '✅',
  'denied': '❌',
  'expired': '⏰',
  'cancelled': '🚫',
  'withdrawn': '↩️',
};

module.exports = {
  subName: 'history',
  name: null,
  aliases: ['processed', 'log'],
  category: 'crew',
  description: 'See processed applications history (owner only)',
  usage: '.crew history [team]',
  groupOnly: false,
  ownerOnly: true,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const filterTeam = (args[0] || '').toUpperCase() || null;
      if (filterTeam && !TEAMS[filterTeam] && !config.crewTeams[filterTeam]) {
        return extra.reply(
          `❌ *ERROR*\n\nDon't know that team: *${filterTeam}*\n\nTeams: ${Object.keys(TEAMS).join(', ')}`
        );
      }

      // Gather all processed apps
      const crewTeams = config.crewTeams || {};
      const allProcessed = [];

      for (const [teamKey, teamInfo] of Object.entries(crewTeams)) {
        if (filterTeam && teamKey !== filterTeam) continue;
        const crew = database.getTeam(teamInfo.jid);
        if (!crew || !crew.processedApps) continue;
        for (const [uid, app] of Object.entries(crew.processedApps)) {
          allProcessed.push({ uid, app, teamKey });
        }
      }

      // Sort by most recent first
      allProcessed.sort((a, b) => (b.app.processedAt || 0) - (a.app.processedAt || 0));

      // Limit to last 20
      const shown = allProcessed.slice(0, 20);

      if (shown.length === 0) {
        return extra.reply(
          `📋 APPLICATION HISTORY\n\n` +
          `No processed applications${filterTeam ? ` for ${filterTeam}` : ''}, ${voice.tag('err')}`
        );
      }

      const lines = [];
      const mentions = [];

      for (const { uid, app, teamKey } of shown) {
        const emoji = ACTION_EMOJI[app.action] || '❓';
        const adminDisplay = app.admin === 'system'
          ? 'system'
          : app.admin ? mention(app.admin) : '—';
        const time = app.processedAt ? fmtDateTime(app.processedAt) : '—';

        lines.push(
          `${emoji} *${uid}* — ${app.action.toUpperCase()}\n` +
          `   👤 ${app.applicantJid ? mention(app.applicantJid) : '—'} | 🏢 ${getTeamDisplayName(teamKey)} | 👮 ${adminDisplay}\n` +
          `   🕐 ${time}` +
          (app.role ? ` | 🏷️ ${app.role}` : '') +
          (app.reason ? `\n   📝 ${app.reason}` : '')
        );
        if (app.applicantJid) mentions.push(app.applicantJid);
        if (app.admin && app.admin !== 'system') mentions.push(app.admin);
      }

      await sock.sendMessage(extra.from, {
        text:
          `📋 APPLICATION HISTORY` +
          (filterTeam ? ` — ${filterTeam}` : ` — ALL TEAMS`) + '\n\n' +
          `👥 Total processed: *${allProcessed.length}*` +
          (allProcessed.length > 20 ? ` (showing last 20)` : '') + '\n\n' +
          `----------\n\n` +
          lines.join('\n\n') +
          `\n\n----------\n\n` +
          `_Use \`${prefix}crew history <team>\` to filter by team_`,
        mentions,
      }, { quoted: msg });

    } catch (error) {
      console.error('Crew history error:', error);
      await extra.reply(`❌ *ERROR*\n\n${voice.openErr()} — couldn't pull the history, shame`);
    }
  },
};
