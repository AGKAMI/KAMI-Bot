/**
 * Crew Reroll Command — owner resets a denied/withdrawn/expired application
 * so the applicant can reapply fresh.
 * Usage: .crew reroll <UID>
 * Owner-only. Removes the processed record and notifies the applicant.
 */

const database = require('../../database');
const config = require('../../config');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { getTeamDisplayName } = require('../../utils/teamName');
const nameCache = require('../../utils/nameCache');

module.exports = {
  subName: 'reroll',
  name: null,
  category: 'crew',
  description: 'Reset a denied app so they can reapply (owner only)',
  usage: '.crew reroll <UID>',
  groupOnly: false,
  ownerOnly: true,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const uid = (args[0] || '').toUpperCase();
      if (!uid) {
        return extra.reply(
          `❌ *ERROR*\n\nGive me the App ID\n\nUsage: \`${prefix}crew reroll SS-XXXXX\``
        );
      }

      // Check if it's still pending
      const pendingApp = database.getApplicantByUid(uid);
      if (pendingApp) {
        return extra.reply(
          `❌ *ERROR*\n\n*${uid}* is still *pending* — no need to reroll\n` +
          `Accept it with: \`${prefix}crew accept ${uid}\` or deny with: \`${prefix}crew deny ${uid} <reason>\``
        );
      }

      // Find the processed record
      const processed = database.getProcessedApp(uid);
      if (!processed) {
        return extra.reply(
          `❌ *ERROR*\n\nNothing with that ID: *${uid}* — pending or processed`
        );
      }

      if (processed.action === 'accepted') {
        return extra.reply(
          `❌ *ERROR*\n\n*${uid}* was *accepted* — they're already in the crew\n` +
          `To get rid of them, use: \`${prefix}crew remove @user\``
        );
      }

      const teamKey = processed.team;
      const applicantJid = processed.applicantJid;
      const teamGroupJid = processed.groupJid || config.crewTeams[teamKey]?.jid;

      // Remove the processed record (getTeam can return null for an unmapped jid —
      // the old bare `crew.processedApps` threw a TypeError on that)
      const crew = database.getTeam(teamGroupJid);
      if (crew && crew.processedApps && crew.processedApps[uid]) {
        delete crew.processedApps[uid];
        database.updateTeam(teamGroupJid, crew);
        database.flushCrew();
      }

      // Log admin action for audit trail
      database.logAdminAction({
        action: 'rerolled',
        appUid: uid,
        team: teamKey,
        admin: extra.sender,
        applicant: applicantJid,
      });

      // Notify the applicant
      try {
        await sock.sendMessage(applicantJid, {
          text: `🔄 *APPLICATION RESET*\n\n` +
                `Your *${getTeamDisplayName(teamKey)}* application (ID: *${uid}*) was reset by the owner.\n\n` +
                `You can reapply fresh: \`${prefix}crew apply ${teamKey}\`\n` +
                `_Your old answers have been cleared._`
        });
      } catch (dmErr) {
        console.error('[CREW REROLL] DM failed:', dmErr.message);
      }

      await extra.reply(
        `✅ REROLLED\n\n` +
        `🆔 App ID: *${uid}*\n` +
        `👤 ${nameCache.who(applicantJid)}\n` +
        `🏢 Team: *${getTeamDisplayName(teamKey)}*\n` +
        `📋 Previous action: *${processed.action}*\n\n` +
        `_Processed record cleared. Applicant can reapply._`
      );

    } catch (error) {
      console.error('Crew reroll error:', error);
      await extra.reply(`❌ *ERROR*\n\n${voice.openErr()} — couldn't reroll it, shame`);
    }
  },
};
