/**
 * Crew Accept Command — accept an applicant by their Application ID (UID).
 * Usage: .crew accept <UID> [role]
 * Only the team's group admins (or the owner) can accept.
 * On accept: adds to crew + DMs the applicant the "hired" message + group invite.
 */

const database = require('../../database');
const config = require('../../config');
const axios = require('axios');
const { TEAMS, buildHiredMessage } = require('./crewForms');
const { sendButtons } = require('../../utils/buttonHelper');
const { bold, pick, SLANG, mention, voice } = require('../../utils/format');
const { fmtDateTime } = require('../../utils/sast');
const { logDbChange, logError, logJidResolution } = require('../../utils/botLogger');
const { getRoleEmoji, getTeamDisplayName } = require('../../utils/teamName');
const nameCache = require('../../utils/nameCache');
const { normalizeJidWithLid, buildComparableIds } = require('../../utils/jidHelper');

// ── Group-presence verification ───────────────────────────────
// Before claiming someone is "already accepted", verify they are actually
// still in the team's group. A processedApps record can lie if the accept
// flow crashed mid-way (trackProcessedApp wrote "accepted" but addCrewMember
// / groupParticipantsUpdate never ran), or if the person was later removed.
async function isPersonInGroup(sock, groupJid, applicantJid) {
  if (!groupJid || !applicantJid) return false;
  try {
    const meta = await sock.groupMetadata(groupJid).catch(() => null);
    if (!meta || !meta.participants) return false;
    const targets = buildComparableIds(applicantJid);
    return meta.participants.some(p => targets.includes(p.id));
  } catch (e) {
    return false;
  }
}

module.exports = {
  subName: 'accept',
  name: null,
  aliases: ['hire'],
  category: 'crew',
  description: 'Accept an applicant with their App ID',
  usage: '.crew accept <UID> [role]',
  groupOnly: false,
  ownerOnly: false,

  async execute(sock, msg, args, extra) {

  const prefix = config.prefix || '.';
    try {
      const uid = (args[0] || '').toUpperCase();
      if (!uid) {
        return extra.reply(
          `❌ *ERROR*\n\nNo App ID given\n\nUsage: \`${prefix}crew accept SS-XXXXX [role]\``
        );
      }

      const app = database.getApplicantByUid(uid);
      if (!app) {
        // Check if it was already processed
        const processed = database.getProcessedApp(uid);
        if (processed) {
          const time = fmtDateTime(processed.processedAt);
          const byWho = processed.adminName || nameCache.who(processed.admin);

          if (processed.action === 'accepted') {
            // Verify they are actually still in the team's group before
            // claiming "already accepted". A processedApps record can lie if
            // the accept flow crashed mid-way (trackProcessedApp wrote
            // "accepted" but groupParticipantsUpdate never ran).
            const stillInGroup = await isPersonInGroup(
              sock,
              processed.groupJid,
              processed.applicantJid
            );
            if (!stillInGroup) {
              // Stale record — clear it so the admin can re-accept for real.
              try {
                database.removeProcessedApp(processed.groupJid, uid);
                database.flushCrew();
              } catch (e) {
                console.error('[ACCEPT] could not clear stale processed record:', e.message);
              }
              // Fall through to fresh accept below.
            } else {
              return extra.reply(
                `❌ *ERROR*\n\nEish — *${uid}* was already accepted by ${byWho} on ${time}` +
                (processed.role ? `\n🏷️ Role given: ${processed.role}` : '')
              );
            }
          } else {
            return extra.reply(
              `❌ *ERROR*\n\nEish — *${uid}* was already denied by ${byWho} on ${time}` +
              (processed.reason ? `\n📝 Reason: ${processed.reason}` : '')
            );
          }
        }
        return extra.reply(
          `❌ *ERROR*\n\nNothing with that ID: *${uid}*\nCheck the App ID and try again`
        );
      }

      // Atomic: remove app immediately to prevent double-accept race condition
      // (groupJid first; app.team is a team KEY like 'KSSMP', not a group jid —
      // falling back to it made this remove a silent no-op and left the race
      // window open. Same resolution as cancel/deny/withdraw.)
      try {
        database.removeApplicant(app.groupJid || (config.crewTeams[app.team] || {}).jid, uid);
      } catch (e) {
        console.error('[ACCEPT] atomic removeApplicant failed:', e.message);
      }

      // Resolve LID → phone JID for DMs (WhatsApp can't DM LID JIDs)
      const rawJid = app.jid;
      const applicantJid = (() => {
        if (!rawJid) return rawJid;
        // If already @s.whatsapp.net, use as-is
        if (rawJid.includes('@s.whatsapp.net')) return rawJid;
        // Try LID → PN mapping
        const resolved = normalizeJidWithLid(rawJid);
        if (resolved && resolved.includes('@s.whatsapp.net')) return resolved;
        // Try stripping device suffix
        const stripped = rawJid.replace(/:\d+@/, '@');
        if (stripped.includes('@s.whatsapp.net')) return stripped;
        // Last resort — return original
        return rawJid;
      })();

      // Resolve teamKey — verify app.team matches the stored groupJid
      let teamKey = app.team;
      const appGroupJid = app.groupJid;
      const configTeam = config.crewTeams[teamKey];

      // If app.team's config JID doesn't match the stored groupJid, find the correct team
      if (appGroupJid && configTeam && configTeam.jid !== appGroupJid) {
        for (const [key, team] of Object.entries(config.crewTeams)) {
          if (team.jid === appGroupJid) {
            teamKey = key;
            break;
          }
        }
      }

      const teamGroupJid = config.crewTeams[teamKey]?.jid || appGroupJid;

      // Permission: owner, a team admin (DM-approved), or a group admin of the team's group
      let isTeamAdmin = database.isTeamAdmin(extra.sender);
      let isGroupAdmin = false;
      if (!extra.isOwner && !isTeamAdmin) {
        try {
          const meta = await sock.groupMetadata(teamGroupJid).catch(() => null);
          if (meta && meta.participants) {
            isGroupAdmin = meta.participants.some(p =>
              p.id === extra.sender && (p.admin === 'admin' || p.admin === 'superadmin')
            );
          } else {
            // Metadata fetch failed — fall back to team admin check only
            console.error(`[ACCEPT] metadata fetch failed for ${teamGroupJid}`);
          }
        } catch (e) {
          console.error('[ACCEPT] metadata error:', e.message);
        }
      }
      if (!extra.isOwner && !isTeamAdmin && !isGroupAdmin) {
        return extra.reply(
          '❌ *ERROR*\n\nOnly ' + getTeamDisplayName(teamKey) + ' admins can accept applications'
        );
      }

      // Role (default: lowest custom role)
      const validRoles = teamGroupJid ? database.getCustomRoles(teamGroupJid) : ['member'];
      let role = validRoles[0];
      let roleWarn = '';
      for (const arg of args.slice(1)) {
        const lower = arg.toLowerCase();
        if (validRoles.includes(lower)) {
          role = lower;
        } else if (arg.toLowerCase() !== role) {
          roleWarn = `\n⚠️ _"${arg}" isn't a valid role. Roles: ${validRoles.join(', ')} — using *${role}* instead._`;
        }
      }

      // Add the applicant to the team's WhatsApp group FIRST
      let addedToGroup = false;
      let addErrorMsg = '';
      if (teamGroupJid) {
        // Build candidate JIDs — same method as !add (prefer @s.whatsapp.net)
        const candidateJids = [];
        // 1. Strip device suffix: 27683993925:0@s.whatsapp.net → 27683993925@s.whatsapp.net
        const stripped = applicantJid.replace(/:\d+@/, '@');
        if (stripped !== applicantJid) candidateJids.push(stripped);
        // 2. LID → PN mapping
        const resolved = normalizeJidWithLid(applicantJid);
        if (resolved && resolved !== applicantJid && resolved !== stripped) candidateJids.push(resolved);
        // 3. buildComparableIds variants
        for (const v of buildComparableIds(applicantJid)) {
          if (!candidateJids.includes(v)) candidateJids.push(v);
        }
        // 4. Original as last resort
        candidateJids.push(applicantJid);

        for (const jid of candidateJids) {
          try {
            // Honest status codes — a 403 privacy return used to count as
            // addedToGroup (the accept reply then claimed they were in)
            const res = await sock.groupParticipantsUpdate(teamGroupJid, [jid], 'add');
            const raw = res && res[0];
            const code = String((raw && (raw.status ?? raw.code)) ?? '');
            if (code === '200' || code === '201' || code === '408') {
              addedToGroup = true;
              addErrorMsg = '';
              break;
            }
            addErrorMsg = 'status ' + (code || 'unknown');
          } catch (e) {
            addErrorMsg = e.message || 'unknown error';
          }
        }
        if (!addedToGroup) {
          console.error('[CREW ACCEPT] group add failed:', addErrorMsg);
        }
      }

      // Always update DB — person is accepted regardless of group add success
      // If group add failed, admin can manually add them later and DB is already correct
      if (teamGroupJid) {
        database.addCrewMember(teamGroupJid, applicantJid, {
          role,
          joined: Date.now(),
          addedBy: extra.sender,
          accepted: true,
          inGroup: addedToGroup,
        });
        try { logDbChange('crew_member', 'add', applicantJid, teamKey, null, { role, joined: Date.now(), addedBy: extra.sender, accepted: true, inGroup: addedToGroup }, extra.sender || 'bot'); } catch (e) {}

        // Track owner-added members for protection
        if (extra.isOwner) {
          const { buildComparableIds } = require('../../utils/jidHelper');
          for (const v of [applicantJid, ...buildComparableIds(applicantJid)]) {
            database.unbanMember(teamGroupJid, v);
          }
          database.addOwnerAddedMember(teamGroupJid, applicantJid, extra.sender);
        }
      }

      // Track as processed before removing
      database.trackProcessedApp(teamGroupJid, app.appUid, {
        action: 'accepted',
        admin: extra.sender,
        adminName: msg.pushName || extra.pushName || null,
        role,
        applicantJid,
        applicantName: app.name || nameCache.get(applicantJid) || null,
        team: teamKey,
      });
      try { logDbChange('processed_app', 'accept', app.appUid, teamKey, { status: 'pending' }, { action: 'accepted', admin: extra.sender, role }, extra.sender || 'bot'); } catch (e) {}

      // Log admin action for audit trail
      database.logAdminAction({
        action: 'accepted',
        appUid: app.appUid,
        team: teamKey,
        admin: extra.sender,
        applicant: applicantJid,
        role: role,
      });

      // Join-gate ledger — the bot vouches for this member in this group
      // (belt-and-braces: the group-participants event with author=bot
      // also marks it, but events can be missed/raced)
      try {
        require('../../utils/joinGate').markBotAdded(teamGroupJid, applicantJid, 'application-accept', extra.sender);
      } catch (e) {}

      // Force-flush the crew DB — the roster write MUST survive. The
      // debounced 2s flush silently lost accept-time roster writes across
      // every process lifetime (audit entries proved accepts happened
      // while rosters stayed empty; only the group-participant sync
      // backfilled them later).
      database.flushCrew();

      // Remove the pending application
      database.removeApplicant(teamGroupJid, app.appUid);

      // Build the hired message with the team's invite link
      const inviteLink = config.crewTeams[teamKey]?.invite
        ? 'https://chat.whatsapp.com/' + config.crewTeams[teamKey].invite
        : null;
      const hiredText = buildHiredMessage(teamKey, inviteLink);

      // Join/copy buttons — they're accepted, so the direct link is correct
      const hiredButtons = [];
      if (inviteLink) {
        hiredButtons.push({ text: '🔗 Join the Group', url: inviteLink });
        hiredButtons.push({ text: '📋 Copy Invite Link', displayText: inviteLink });
      }

      // DM the applicant the hired message, attaching the team group's profile pic as the caption image
      try {
        let sent = false;
        try {
          const ppUrl = await sock.profilePictureUrl(teamGroupJid, 'image');
          if (ppUrl) {
            const picRes = await axios.get(ppUrl, { responseType: 'arraybuffer' });
            await sendButtons(sock, applicantJid, {
              image: Buffer.from(picRes.data),
              caption: hiredText,
              text: hiredText,
              footer: config.botName || 'KAMI Bot',
              buttons: hiredButtons,
            });
            sent = true;
          }
        } catch (ppErr) {
          console.error('[CREW ACCEPT] pp fetch failed:', ppErr.message);
        }
        if (!sent) {
          if (hiredButtons.length > 0) {
            await sendButtons(sock, applicantJid, {
              text: hiredText,
              footer: config.botName || 'KAMI Bot',
              buttons: hiredButtons,
            });
          } else {
            await sock.sendMessage(applicantJid, { text: hiredText });
          }
        }
      } catch (dmErr) {
        console.error('[CREW ACCEPT] hired DM failed:', dmErr.message);
        try { logError(dmErr, { command: 'crew.accept', jid: applicantJid, teamKey, step: 'hired_dm', appUid }); } catch (e) {}
      }

      // Log the final accept outcome for agent tracking
      try { logDbChange('crew_member', 'accept_finalize', applicantJid, teamKey, { status: 'pending' }, { accepted: true, addedToGroup, role, dmSent: !dmErr }, extra.sender || 'bot'); } catch (e) {}
      try { logJidResolution(app.jid, applicantJid, buildComparableIds(app.jid), 'exact', 'crew.accept'); } catch (e) {}

      const roleEmoji = getRoleEmoji(role, validRoles);
      const ownerVIP = extra.isOwnerMentioned;

      await sock.sendMessage(extra.from, {
        text:
          '✅ *SUCCESS*\n\n' +
          (ownerVIP
            ? '👑 THE BOSS HAS SPOKEN 👑\n\n'
            : '🎉 MEMBER ACCEPTED\n\n') +
          '🆔 App ID: ' + bold(uid) + '\n' +
          '👤 ' + mention(applicantJid) + '\n' +
          '🏷️ Role: ' + roleEmoji + ' ' + bold(role) + '\n\n' +
          (addedToGroup
            ? '✅ Added to the ' + teamKey + ' group\n'
            : '⚠️ Couldn\'t add them to the group' +
              (addErrorMsg ? ` (${addErrorMsg})` : '') +
              '\n Invite link sent to them in DM') +
          roleWarn + '\n' +
          (ownerVIP
            ? '_The owner himself has accepted this member. Welcome to the squad._ 👑'
            : '_Hired message, group pic and invite all sent to them_' + ' ' + voice.tag('neutral')),
        mentions: applicantJid ? [applicantJid] : [],
      }, { quoted: msg });

    } catch (error) {
      console.error('Crew accept error:', error);
      console.error('Crew accept error stack:', error.stack);
      await extra.reply('❌ *ERROR*\n\n' + voice.openErr() + ' — couldn\'t accept applicant\n\n`' + error.message + '`');
    }
  },
};