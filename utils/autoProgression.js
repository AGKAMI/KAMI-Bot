/**
 * Auto Progression Engine
 * Promotes crew members based on activity — uses per-team ranks from config.
 *
 * Dual cooldown system:
 *   1. In-memory Set (`promotedThisCycle`) — immediate, survives within session
 *   2. DB field (`lastPromoted`) — survives bot restarts
 *
 * Both must be clear for a member to be eligible.
 */

const database = require('../database');
const config = require('../config');
const { fmtDate } = require('./sast');

// ── Progression Thresholds ────────────────────────────────
// Ratio: 2.74 msgs/day — leader at 365 days
const PROMOTION_THRESHOLDS = [
  { minMessages: 100,  minDaysActive: 36 },   // ~1 month
  { minMessages: 300,  minDaysActive: 109 },  // ~3.5 months
  { minMessages: 600,  minDaysActive: 219 },  // ~7 months
  { minMessages: 800,  minDaysActive: 292 },  // ~10 months
  { minMessages: 1000, minDaysActive: 365 },  // 1 year
];

const getThresholds = (index) => {
  // Recruit tier (index -1, role 'member' on ladders that don't spell it
  // out) uses the entry threshold — never PROMOTION_THRESHOLDS[-1] which
  // is undefined and would silently fall through to the TOP threshold.
  return PROMOTION_THRESHOLDS[Math.max(0, index)] || PROMOTION_THRESHOLDS[PROMOTION_THRESHOLDS.length - 1];
};

// Map a stored role to its ladder index. Returns:
//   -1  recruit tier — 'member'/empty on a ladder that doesn't list 'member'
//       (SSRS/KSSPS/KSSMP/KSSMS ladders start at their first real rank)
//   >=0 exact ladder index (case-insensitive)
//   -2  unknown custom role — not promotable
const _roleIndex = (role, ranks) => {
  const norm = String(role || '').trim().toLowerCase();
  if (!norm || norm === 'member') {
    return ranks.some(r => r.toLowerCase() === 'member') ? ranks.findIndex(r => r.toLowerCase() === 'member') : -1;
  }
  const idx = ranks.findIndex(r => r.toLowerCase() === norm);
  return idx === -1 ? -2 : idx;
};

// How often to run (in ms) — default every hour
const CHECK_INTERVAL = 60 * 60 * 1000;

// Cooldown per member — don't re-promote within this window
const MEMBER_COOLDOWN = 24 * 60 * 60 * 1000; // 24 hours

// ── In-memory cooldown Set ────────────────────────────────
// Primary guard: tracks JIDs promoted during this session.
// Survives within the session even if DB reads fail or lastPromoted
// was never set for older members. Cleared on bot restart (which is
// fine because the DB lastPromoted field is the persistent backup).
const promotedThisSession = new Set();

/**
 * Get rank hierarchy for a team from config
 */
const getTeamRanks = (teamKey) => {
  const configRanks = config.crewTeams?.[teamKey]?.ranks;
  if (configRanks && configRanks.length > 0) return configRanks;
  return ['member', 'senior member', 'moderator', 'admin', 'co-leader', 'leader'];
};

/**
 * Check one group for eligible promotions
 * Returns array of { memberJid, from, to, activity } for each auto-promotion
 */
const checkGroup = async (sock, groupJid, teamKey) => {
  const promotions = [];
  const allActivity = database.getGroupMemberActivity(groupJid);
  const ranks = getTeamRanks(teamKey);

  console.log(`[AUTO-PROGRESSION] Checking ${teamKey} — ${Object.keys(allActivity).length} members, Set size: ${promotedThisSession.size}`);

  const { buildComparableIds } = require('../utils/jidHelper');

  let unknownRoles = 0;

  for (const [memberJid, data] of Object.entries(allActivity)) {
    const memberNum = memberJid.split(':')[0].split('@')[0].replace(/\D/g, '');

    // ── Owner-demoted blacklist — never auto-promote them ──
    const demotedVariants = buildComparableIds(memberJid);
    if (demotedVariants.some(v => database.isOwnerDemoted(groupJid, v))) {
      console.log(`[AUTO-PROGRESSION] SKIP ${memberNum} — demoted by owner (blacklist)`);
      continue;
    }

    // ── Cooldown check #1: in-memory Set (primary) ──
    if (promotedThisSession.has(memberJid)) {
      console.log(`[AUTO-PROGRESSION] SKIP ${memberNum} — promoted this session (in-memory cooldown)`);
      continue;
    }

    // ── Cooldown check #2: DB lastPromoted field (backup) ──
    const lastPromoted = data.lastPromoted;
    if (lastPromoted && typeof lastPromoted === 'number' && lastPromoted > 0) {
      const elapsed = Date.now() - lastPromoted;
      if (elapsed < MEMBER_COOLDOWN) {
        const hoursLeft = Math.ceil((MEMBER_COOLDOWN - elapsed) / (60 * 60 * 1000));
        console.log(`[AUTO-PROGRESSION] SKIP ${memberNum} — DB cooldown: ${hoursLeft}h remaining`);
        continue;
      }
    }

    // Find current rank in hierarchy — 'member' is the recruit tier even
    // when the team's ladder doesn't list it (see _roleIndex)
    const currentRankIndex = _roleIndex(data.role, ranks);
    if (currentRankIndex === -2) {
      unknownRoles++;
      continue;
    }
    if (currentRankIndex >= ranks.length - 1) continue;

    // Next rank
    const nextRank = ranks[currentRankIndex + 1];

    // Skip if already at this rank (safety check)
    if (data.role?.toLowerCase() === nextRank.toLowerCase()) continue;

    const { minMessages, minDaysActive } = getThresholds(currentRankIndex);

    // Only log members at least halfway to either bar — the full CHECK
    // dump was ~50 lines/cycle of 1-msg members nobody acts on
    if (data.totalMessages * 2 >= minMessages || data.daysActive * 2 >= minDaysActive) {
      console.log(`[AUTO-PROGRESSION] CHECK ${memberNum}: role="${data.role}" msgs=${data.totalMessages}/${minMessages} days=${data.daysActive}/${minDaysActive} lastPromoted=${lastPromoted || 'NONE'}`);
    }

    // Check thresholds
    if (data.totalMessages >= minMessages && data.daysActive >= minDaysActive) {
      console.log(`[AUTO-PROGRESSION] ELIGIBLE ${memberNum} → ${nextRank}`);
      // Auto-promote
      try {
        const member = database.getCrewMember(groupJid, memberJid);
        if (!member) continue;

        // Double-check: verify current role in DB still matches (prevent double-promote)
        const dbRoleIndex = _roleIndex(member.role, ranks);
        if (dbRoleIndex === -2 || dbRoleIndex >= ranks.length - 1) continue;
        if (member.role?.toLowerCase() === nextRank.toLowerCase()) continue;

        // ── Set in-memory cooldown FIRST (immediate protection) ──
        promotedThisSession.add(memberJid);

        // ── Update DB with role + lastPromoted timestamp ──
        const now = Date.now();
        database.addCrewMember(groupJid, memberJid, {
          ...member,
          role: nextRank,
          lastPromoted: now,
        });

        // Verify the write succeeded by reading back
        const verifyMember = database.getCrewMember(groupJid, memberJid);
        if (!verifyMember?.lastPromoted) {
          console.error(`[AUTO-PROGRESSION] WARNING: lastPromoted not persisted for ${memberNum}! In-memory cooldown will hold.`);
        } else {
          console.log(`[AUTO-PROGRESSION] DB VERIFIED: ${memberNum} role="${verifyMember.role}" lastPromoted=${verifyMember.lastPromoted} — Set now has ${promotedThisSession.size} entries`);
        }

        // Notify the group
        await sock.sendMessage(groupJid, {
          text:
            `⬆️ *AUTO-PROGRESSION*\n\n` +
            `@${memberNum} promoted to *${nextRank}*\n\n` +
            `📊 Activity: ${data.totalMessages} msgs over ${data.daysActive} days\n` +
            `📈 Met threshold for ${nextRank}\n\n` +
            `_Consistency pays off, ${voice.tag('neutral')}_ 👑`,
          mentions: [memberJid],
        });

        // DM the member
        try {
          await sock.sendMessage(memberJid, {
            text:
              `⬆️ *YOU GOT PROMOTED* 🎉\n\n` +
              `You're now *${nextRank}* in ${teamKey}\n\n` +
              `📊 Your activity: ${data.totalMessages} msgs over ${data.daysActive} days\n` +
              `📈 You made the cut — keep that energy up!\n\n` +
              `_KAMI sees the effort, ${voice.tag('affirm')}_ 👑`,
          });
        } catch (e) {}

        promotions.push({
          memberJid,
          from: data.role,
          to: nextRank,
          activity: { messages: data.totalMessages, days: data.daysActive },
        });

        console.log(`[AUTO-PROGRESSION] ${memberNum} → ${nextRank} in ${teamKey} (${data.totalMessages} msgs, ${data.daysActive} days)`);
      } catch (e) {
        console.error(`[AUTO-PROGRESSION] Failed to promote ${memberJid}:`, e.message);
      }
    }
  }

  if (unknownRoles > 0) {
    console.log(`[AUTO-PROGRESSION] ${teamKey}: ${unknownRoles} member(s) skipped — custom role not in ladder`);
  }

  return promotions;
};

/**
 * Check all crew teams for eligible promotions
 * Called on a timer from index.js
 */
const runProgressionCheck = async (sock) => {
  console.log('[AUTO-PROGRESSION] Running progression check...');

  const teamMap = database.getTeamMap();
  const allTeams = { ...teamMap };
  for (const [key, info] of Object.entries(config.crewTeams || {})) {
    if (!allTeams[key]) allTeams[key] = info;
  }

  let totalPromotions = 0;

  for (const [teamKey, teamInfo] of Object.entries(allTeams)) {
    try {
      const promotions = await checkGroup(sock, teamInfo.jid, teamKey);
      totalPromotions += promotions.length;
    } catch (e) {
      console.error(`[AUTO-PROGRESSION] Error checking ${teamKey}:`, e.message);
    }
  }

  if (totalPromotions > 0) {
    console.log(`[AUTO-PROGRESSION] Auto-promoted ${totalPromotions} members`);
  } else {
    console.log('[AUTO-PROGRESSION] No eligible promotions this cycle');
  }
};

/**
 * Start the progression timer
 * Call this once from index.js after bot connects
 */
let _progressionInterval = null;
let _inactiveInterval = null;

const startProgressionEngine = (sock) => {
  // Clear any previous engine (prevents duplicate intervals on reconnect)
  if (_progressionInterval) {
    clearInterval(_progressionInterval);
    _progressionInterval = null;
  }
  if (_inactiveInterval) {
    clearInterval(_inactiveInterval);
    _inactiveInterval = null;
  }

  console.log(`[AUTO-PROGRESSION] Engine started (checking every ${CHECK_INTERVAL / 60000} min)`);

  // Run progression check after 5 minutes (give bot time to settle), then hourly
  setTimeout(() => runProgressionCheck(sock), 5 * 60 * 1000);
  _progressionInterval = setInterval(() => runProgressionCheck(sock), CHECK_INTERVAL);

  // Inactive notices — scan hourly + 5 min after startup, but each group's
  // NOTICE fires at most every noticeCooldown (persisted per-group cooldown in
  // _state.groups). The short scan cadence is restart-proof: frequent
  // restarts reset intervals, but the persisted cooldown + the next hourly
  // scan still catch expiry within an hour. A weekly-only interval would
  // starve under frequent restarts.
  setTimeout(() => runInactiveCheck(sock), 5 * 60 * 1000);
  _inactiveInterval = setInterval(() => runInactiveCheck(sock), CHECK_INTERVAL);
};

const stopProgressionEngine = () => {
  if (_progressionInterval) {
    clearInterval(_progressionInterval);
    _progressionInterval = null;
  }
  if (_inactiveInterval) {
    clearInterval(_inactiveInterval);
    _inactiveInterval = null;
  }
  console.log('[AUTO-PROGRESSION] Engine stopped');
};

// ── Inactive Member Notices & Auto-Kick ───────────────────
// Policy: quiet ≥ inactiveWindow → flagged on the next scan (flagging is
// independent of the notice cooldown), then kicked once gracePeriod has
// passed (0 = same scan). No owner approval step.
// Policy comes from utils/kickSettings.js — hot-reloaded every pass:
//   effective = defaults ← global ← per-group override
// Knobs: enabled, inactiveWindow, gracePeriod, minMessages,
//        noticeCooldown (per-group) + maxKicksPerCycle (per-group cap).
const kickSettings = require('./kickSettings');
const fs = require('fs');
const path = require('path');
const ALERT_DB = path.join(__dirname, '..', 'database', 'inactiveAlerts.json');

// v2 state: groups → last notice ts, flagged → { groupJid → { memberJid → flaggedAt } }
let _state = { groups: {}, flagged: {}, holdUntil: 0 };

const _saveState = () => {
  try { fs.writeFileSync(ALERT_DB, JSON.stringify(_state, null, 2)); } catch (e) {}
};
const _loadState = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(ALERT_DB, 'utf8'));
    if (raw && typeof raw === 'object' && (raw.groups || raw.flagged)) {
      _state = {
        groups: raw.groups || {},
        flagged: raw.flagged || {},
        holdUntil: raw.holdUntil || 0,
      };
      return;
    }
  } catch (e) {} // no file yet
  // Fresh start — or v1 format ({ jid: ts }): hold every group for one cooldown
  // period so a deploy never re-notices a group that was just messaged.
  _state = { groups: {}, flagged: {}, holdUntil: Date.now() };
  _saveState();
};
_loadState();

// ── Bulk-message safety ───────────────────────────────────
// Group notices only — never DMs (cold DMs to non-contacts got all three
// accounts restricted even at 5/cycle). Max 5 group notices per hourly cycle.
const MAX_NOTICES_PER_CYCLE = 5;

// Identity across LID/PN variants — one person, one entry.
const { buildComparableIds } = require('./jidHelper');
const { getTeamDisplayName } = require('./teamName');
const { voice, mention } = require('../utils/format');

const _digits = (jid) => String(jid || '').split(':')[0].split('@')[0].replace(/\D/g, '');
const _dayMs = 24 * 60 * 60 * 1000;

// The connected account can appear in group rosters under either its PN JID
// or its LID. Protect both identities (and their known mapped variants) from
// inactivity notices/kicks; comparing only sock.user.id misses LID-only rows.
const _isPhoneJid = jid => typeof jid === 'string' &&
  (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@hosted'));

const _buildBotIdentity = (sock) => {
  const jids = new Set();
  for (const jid of [sock?.user?.id, sock?.user?.lid].filter(Boolean)) {
    jids.add(String(jid));
    try { for (const variant of buildComparableIds(jid)) jids.add(String(variant)); } catch (_) {}
  }
  const pnDigits = new Set([...jids].filter(_isPhoneJid).map(_digits).filter(Boolean));
  return { jids, pnDigits };
};

const _isBotIdentity = (jid, identity) => {
  if (!jid || !identity) return false;
  let variants = [String(jid)];
  try { variants = [...new Set([...variants, ...buildComparableIds(jid).map(String)])]; } catch (_) {}
  if (variants.some(variant => identity.jids.has(variant))) return true;
  return variants.some(variant => _isPhoneJid(variant) && identity.pnDigits.has(_digits(variant)));
};

const _teamLabel = (info) =>
  info.name || getTeamDisplayName(info.key || info.jid, null) || info.key || info.jid || 'Unknown';

// Notice closing line — with grace 0 the flag itself is the warning.
const _noticeTail = (s) =>
  s.gracePeriod > 0
    ? `_Pop in and stay active hey — inactive ${kickSettings.fmtDuration(s.gracePeriod)} more after this = removed_`
    : `_Still quiet and you're removed automatically_`;

const _collectTeams = () => {
  const merged = { ...(database.getTeamMap() || {}) };
  for (const [key, info] of Object.entries(config.crewTeams || {})) {
    if (!merged[key]) merged[key] = info;
  }
  // Same JID can appear under teamMap + config keys — dedupe by JID
  const byJid = new Map();
  for (const [key, info] of Object.entries(merged)) {
    if (!info?.jid || byJid.has(info.jid)) continue;
    byJid.set(info.jid, { key, ...info });
  }
  return byJid;
};

const isCrewGroupJid = (jid) => _collectTeams().has(jid);

// ── Inactive computation (window + minMessages) ───────────
// Replaces database.getInactiveMembers: honours per-group effective settings.
// minMessages > 1 counts msgs inside the window from groupStats daily counts.
const _inactiveFromActivity = (groupJid, activity, s, now) => {
  const inactive = {};
  const windowDays = s.inactiveWindow / _dayMs;
  const cutoff = now - s.inactiveWindow;
  // Exclude owner numbers from inactive checks (defense in depth — already
  // excluded at the database.getGroupMemberActivity level).
  const ownerDigits = new Set(
    (config.ownerNumber || []).map(n => {
      let d = String(n || '').replace(/\D/g, '');
      if (!d) return '';
      if (d.startsWith('0') && d.length >= 8) d = (config.defaultCountryCode || '27') + d.slice(1);
      return d;
    }).filter(Boolean)
  );
  for (const [jid, data] of Object.entries(activity)) {
    const digits = _digits(jid);
    if (digits && ownerDigits.has(digits)) continue; // exclude owner numbers
    if (s.minMessages <= 1) {
      if (!data.lastActive || data.lastActive < cutoff) inactive[jid] = data;
    } else {
      const winMsgs = database.getMessagesInWindow(groupJid, jid, windowDays);
      if (winMsgs < s.minMessages) inactive[jid] = { ...data, windowMsgs: winMsgs };
    }
  }
  return inactive;
};

// ── Dry-run due computation (shared by kick pass + preview) ──
// reason === null → eligible for removal; otherwise why it's excluded.
const _computeDueFlags = (teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now) => {
  const out = [];
  for (const [groupJid, flags] of Object.entries(_state.flagged)) {
    const teamInfo = teamsByJid.get(groupJid);
    if (!teamInfo) continue;
    const s = kickSettings.getEffective(groupJid);
    if (!s.enabled) continue;

    const flagList = Object.entries(flags || {});
    if (!flagList.length) continue;
    const due = flagList.filter(([, ts]) => now - ts >= s.gracePeriod);
    if (!due.length) continue;

    const pmap = participantsByGroup.get(groupJid);
    if (!pmap || !pmap.size) continue;

    const inactiveDigits = new Set();
    for (const jid of Object.keys(inactiveByGroup.get(groupJid) || {})) {
      for (const v of buildComparableIds(jid)) {
        const d = _digits(v);
        if (d) inactiveDigits.add(d);
      }
    }

    const teamName = _teamLabel(teamInfo);
    for (const [entryJid, flaggedAt] of due) {
      const variants = buildComparableIds(entryJid);
      const memberDigits = [...new Set(variants.map(v => _digits(v)).filter(Boolean))];
      const targetId = memberDigits.map(d => pmap.get(d)).find(Boolean);

      let reason = null;
      if (_isBotIdentity(entryJid, botIdentity) || _isBotIdentity(targetId, botIdentity)) reason = 'bot';
      else if (!targetId) reason = 'left';
      else if (!memberDigits.some(d => inactiveDigits.has(d))) reason = 'active';
      else if (memberDigits.some(d => ownerDigits.has(d))) reason = 'owner';
      else if (variants.some(v => database.isOwnerProtected(groupJid, v))) reason = 'protected';
      else {
        // New-member guard: kick-eligible only after firstSeen + window
        const seen = kickSettings.getFirstSeen(memberDigits);
        if (!seen || now - seen.first < s.inactiveWindow) reason = 'too-new';
      }

      out.push({ groupJid, entryJid, flaggedAt, targetId, memberDigits, reason, teamInfo, teamName, s });
    }
  }
  return out;
};

// ── Auto-kick pass ────────────────────────────────────────
// Flag bookkeeping (left/active/owner/protected) always runs. Actual removals
// honour: effective enabled, bot-admin, maxKicksPerCycle (per-group).
// Kick FAILURES keep flags (retry next cycle); terminal states delete them.
const _runKickPass = async (sock, teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now) => {
  const handler = require('../handler');
  let kicked = 0;

  // Group no longer a crew group — drop its flags
  for (const groupJid of Object.keys(_state.flagged)) {
    if (!teamsByJid.has(groupJid)) {
      delete _state.flagged[groupJid];
      _saveState();
    }
  }

  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now);
  const eligible = due.filter(d => !d.reason);

  // Safe bookkeeping: clear flags that can never lead to a kick
  for (const d of due) {
    if (!d.reason || d.reason === 'too-new') continue;
    if (d.reason === 'protected') {
      console.log(`[INACTIVE-CHECK] AUTO-KICK skipped ${d.memberDigits[0]} — owner-protected`);
    } else if (d.reason === 'bot') {
      console.log(`[INACTIVE-CHECK] AUTO-KICK skipped ${d.memberDigits[0]} — bot identity`);
    }
    if (_state.flagged[d.groupJid]) delete _state.flagged[d.groupJid][d.entryJid];
    _saveState();
  }

  const botAdminCache = new Map();
  const kickedByGroup = new Map();
  const capped = new Set();
  for (const d of due) {
    if (d.reason) continue; // too-new keeps its flag; others already cleared
    const cap = d.s.maxKicksPerCycle;
    if ((kickedByGroup.get(d.groupJid) || 0) >= cap) {
      if (!capped.has(d.groupJid)) {
        capped.add(d.groupJid);
        console.log(`[INACTIVE-CHECK] Kick cap reached for ${d.teamInfo.key || d.groupJid} (${cap}/cycle) — remaining kicks roll to the next pass`);
      }
      continue;
    }
    const { groupJid, entryJid, flaggedAt, targetId, memberDigits, teamInfo, teamName, s } = d;

    if (!botAdminCache.has(groupJid)) {
      botAdminCache.set(groupJid, await handler.isBotAdmin(sock, groupJid).catch(() => false));
    }
    if (!botAdminCache.get(groupJid)) {
      console.log(`[INACTIVE-CHECK] AUTO-KICK paused in ${teamInfo.key || groupJid} — bot is not admin`);
      continue; // keep flags — retry when admin again
    }

    // Protection re-add guard — same pattern as commands/admin/kick.js
    const guardIds = [...new Set([...memberDigits, targetId])];
    for (const v of guardIds) handler._botKicked.add(v);
    setTimeout(() => { for (const v of guardIds) handler._botKicked.delete(v); }, 5000);

    try {
      // Honest: refused kicks resolve without throwing — a non-200 used to
      // fall through as success (flag deleted + "Removed from" claimed).
      // Throw into the existing catch so the flag is KEPT (documented policy).
      const { groupAction } = require('./groupActions');
      const kickRes = await groupAction(sock, groupJid, [targetId], 'remove');
      if (!kickRes.ok) throw new Error(kickRes.error || 'kick refused');
      const pmap = participantsByGroup.get(groupJid);
      if (pmap) for (const dd of memberDigits) pmap.delete(dd); // don't mention them in today's notice
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      kicked++;
      kickedByGroup.set(groupJid, (kickedByGroup.get(groupJid) || 0) + 1);

      const when = fmtDate(flaggedAt);
      console.log(`[INACTIVE-CHECK] AUTO-KICKED ${_digits(targetId)} from ${teamInfo.key || groupJid} (flagged ${when})`);
      const graceBit = s.gracePeriod > 0 ? `, still quiet after ${kickSettings.fmtDuration(s.gracePeriod)}` : ', still quiet';
      await sock.sendMessage(groupJid, {
        text:
          `🗑️ *AUTO-KICK*\n\n` +
          `@${_digits(targetId)} — got warned ${when}${graceBit}\n` +
          `Removed from *${teamName}*`,
        mentions: [targetId],
      }).catch(() => {});
      // Pace removals — back-to-back kicks+messages trip WA rate-overlimit (429)
      await new Promise(r => setTimeout(r, 2000));
    } catch (e) {
      console.error(`[INACTIVE-CHECK] Auto-kick failed in ${groupJid} for ${targetId}:`, e.message);
      // Keep flag — retry next cycle
    }
  }
  return kicked;
};

// ── Shared scan: roster + inactive + firstSeen + byMember ──
const _scanAll = async (sock) => {
  const teamsByJid = _collectTeams();
  const ownerDigits = new Set((config.ownerNumber || []).map(n => n.replace(/\D/g, '')).filter(Boolean));
  const botIdentity = _buildBotIdentity(sock);
  const now = Date.now();

  // Member-centric: identity → { jid, inactiveGroups[], roles[] }
  const byMember = new Map(); // anyIdVariant → entry
  const findEntry = (jid) => {
    for (const v of buildComparableIds(jid)) {
      if (byMember.has(v)) return byMember.get(v);
    }
    return null;
  };
  const indexEntry = (entry, jid) => {
    for (const v of buildComparableIds(jid)) byMember.set(v, entry);
  };

  let rosterInactive = 0;
  const participantsByGroup = new Map(); // groupJid → Map(digits → participantId)
  const inactiveByGroup = new Map();     // groupJid → { memberJid → data }

  for (const [groupJid, teamInfo] of teamsByJid) {
    try {
      const s = kickSettings.getEffective(groupJid);
      const activity = database.getGroupMemberActivity(groupJid);
      const inactive = _inactiveFromActivity(groupJid, activity, s, now);
      inactiveByGroup.set(groupJid, inactive);
      const teamName = _teamLabel(teamInfo);

      // Only nudge about groups the member is STILL in — stats include people who left
      const meta = await sock.groupMetadata(groupJid).catch(() => null);
      if (!meta || !meta.participants) continue;
      const pmap = new Map();
      const memberVariants = [];
      for (const p of meta.participants) {
        const d = _digits(p.id);
        if (d && !pmap.has(d)) pmap.set(d, p.id);
        memberVariants.push(buildComparableIds(p.id).map(v => _digits(v)).filter(Boolean));
      }
      participantsByGroup.set(groupJid, pmap);

      // First-seen guard: seed from earliest known activity, else now.
      // Batches the whole roster in ONE load/save of kickConfig.json.
      const hintByDigits = {};
      for (const [jid, data] of Object.entries(activity)) {
        if (!data.firstActive) continue;
        for (const v of buildComparableIds(jid)) {
          const d = _digits(v);
          if (d && (!hintByDigits[d] || data.firstActive < hintByDigits[d])) hintByDigits[d] = data.firstActive;
        }
      }
      kickSettings.ensureFirstSeen(memberVariants, hintByDigits, now);

      for (const [jid, data] of Object.entries(inactive)) {
        rosterInactive++;
        const num = _digits(jid);
        if (_isBotIdentity(jid, botIdentity)) continue;
        if (num && ownerDigits.has(num)) continue;

        // Member must still be in this group (bridge LID/PN via variants)
        const memberDigits = [...new Set(buildComparableIds(jid).map(v => _digits(v)).filter(Boolean))];
        if (!memberDigits.some(d => pmap.has(d))) continue;

        const days = data.lastActive
          ? Math.floor((now - data.lastActive) / _dayMs)
          : null;

        let entry = findEntry(jid);
        if (!entry) {
          entry = { jid, inactiveGroups: [] };
          indexEntry(entry, jid);
        }
        // Same group twice under different keys — keep the worse (older) entry
        if (!entry.inactiveGroups.some(g => g.groupJid === groupJid)) {
          entry.inactiveGroups.push({
            groupJid,
            teamName,
            days,
            lastActive: data.lastActive || null,
            totalMessages: data.totalMessages || 0,
            windowMsgs: data.windowMsgs,
            role: data.role || 'member',
          });
        }
      }
    } catch (e) {
      console.error(`[INACTIVE-CHECK] Error scanning ${teamInfo.key || groupJid}:`, e.message);
    }
  }

  // Bounded growth: drop firstSeen entries unseen for 90 days
  kickSettings.pruneFirstSeen(now);

  return { teamsByJid, participantsByGroup, inactiveByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive };
};

// Members inactive in this group AND still on its roster — shared by the
// flag pre-pass, the hourly notice loop, and the manual notice button.
const _dueForGroup = (groupJid, byMember, pmap) => {
  const out = [];
  const seen = new Set();
  for (const entry of byMember.values()) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    const inThis = entry.inactiveGroups.find(g => g.groupJid === groupJid);
    if (!inThis) continue;
    const memberDigits = [...new Set(buildComparableIds(entry.jid).map(v => _digits(v)).filter(Boolean))];
    if (!memberDigits.some(d => pmap.has(d))) continue;
    out.push({ entry, info: inThis });
  }
  return out;
};

const runInactiveCheck = async (sock) => {
  console.log('[INACTIVE-CHECK] Scanning all crew groups (cross-group)...');

  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, inactiveByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive } = scan;

  // Flag every inactive member the moment they cross the window — kicks track
  // the inactivity clock, not the notice cooldown (notices only space out
  // messages). Existing flags keep their earliest stamp, so re-flagging can
  // never delay a kick.
  let newlyFlagged = 0;
  for (const [groupJid] of teamsByJid) {
    try {
      const s = kickSettings.getEffective(groupJid);
      if (!s.enabled) continue;
      const pmap = participantsByGroup.get(groupJid);
      if (!pmap || !pmap.size) continue;
      const due = _dueForGroup(groupJid, byMember, pmap);
      if (!due.length) continue;
      if (!_state.flagged[groupJid]) _state.flagged[groupJid] = {};
      for (const { entry } of due) {
        if (!_state.flagged[groupJid][entry.jid]) {
          _state.flagged[groupJid][entry.jid] = now;
          newlyFlagged++;
        }
      }
    } catch (e) {
      // One broken group (deleted, metadata fetch failed, bad settings)
      // must not abort flagging for every remaining group
      console.error(`[INACTIVE-CHECK] flag pass failed for ${groupJid}: ${e.message}`);
    }
  }
  if (newlyFlagged) _saveState();

  const kicked = await _runKickPass(sock, teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now);

  // GROUP notices instead of cold DMs.
  // Cold DMs to non-contacts are WhatsApp's highest-risk pattern — they got the
  // owner's accounts restricted three times (even at 5/cycle). Group messages in
  // chats the bot already talks in are far safer, and members still get told
  // via mention. One notice per group every noticeCooldown (effective per-group),
  // ALL inactive members in a single message (no mention cap); flagged members
  // are auto-kicked gracePeriod later.
  let noticesSent = 0;
  let nudgedMembers = 0;
  let groupsInCooldown = 0;
  let groupsDisabled = 0;

  for (const [groupJid, teamInfo] of teamsByJid) {
    if (noticesSent >= MAX_NOTICES_PER_CYCLE) break;
    try {

    const s = kickSettings.getEffective(groupJid);
    if (!s.enabled) {
      groupsDisabled++;
      continue;
    }

    const lastNoticeAt = _state.groups[groupJid] ?? _state.holdUntil ?? 0;
    if (now - lastNoticeAt < s.noticeCooldown) {
      groupsInCooldown++;
      continue;
    }

    const pmap = participantsByGroup.get(groupJid);
    if (!pmap || pmap.size === 0) continue;

    const teamName = _teamLabel(teamInfo);

    // Due members in THIS group (still in the group per pmap)
    const teamDue = _dueForGroup(groupJid, byMember, pmap);
    if (!teamDue.length) continue;

    const lines = teamDue.map(({ entry, info }) => {
      const when = info.days !== null ? `${info.days}d` : 'never';
      const msgs = info.windowMsgs ?? info.totalMessages ?? 0;
      // WhatsApp auto-formats @<digits> as phone numbers with country codes.
      // LID jids (@lid) have user parts that aren't real phone numbers, so
      // WhatsApp adds wrong country codes (e.g. @20403778048191 → +20 0403778048191).
      // Use @mention only for @s.whatsapp.net jids; plain digits for @lid jids.
      const jidStr = String(entry.jid);
      const display = jidStr.includes('@lid') ? _digits(entry.jid) : mention(entry.jid);
      return `• ${display} — ${when} — ${msgs} msgs`;
    });
    const mentions = teamDue.map(({ entry }) => entry.jid);

    await sock.sendMessage(groupJid, {
      text:
        `😴 *ACTIVITY CHECK*\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} quiet for ${kickSettings.fmtDuration(s.inactiveWindow)}+:\n\n` +
        `${lines.join('\n')}` +
        `\n\n${_noticeTail(s)} ${voice.lead('neutral')}`,
    });

    // Persist: this group's next notice is in noticeCooldown. Members get flagged
    // for the kick clock — keep the EARLIEST flag if already flagged (grace runs
    // from the first notice, so re-notices can't delay a kick forever).
    _state.groups[groupJid] = now;
    if (!_state.flagged[groupJid]) _state.flagged[groupJid] = {};
    for (const { entry } of teamDue) {
      if (!_state.flagged[groupJid][entry.jid]) _state.flagged[groupJid][entry.jid] = now;
    }
    _saveState();

    noticesSent++;
    nudgedMembers += teamDue.length;

    await new Promise(r => setTimeout(r, 3000));
    } catch (e) {
      // One group's failed send (429, bot removed, group deleted) must not
      // abort notices for every remaining group this cycle
      console.error(`[INACTIVE-CHECK] notice pass failed for ${groupJid}: ${e.message}`);
    }
  }

  console.log(
    `[INACTIVE-CHECK] Done: ${noticesSent} group notice(s), ${nudgedMembers} members nudged, ` +
    `${groupsInCooldown} group(s) in notice cooldown, ${groupsDisabled} disabled, ${kicked} auto-kicked, ` +
    `${byMember.size} unique inactive members (from ${rosterInactive} roster hits) across ${teamsByJid.size} groups`
  );
};

// ── Preview (dry run) ─────────────────────────────────────
// Owner-only from the command side. No removals, no flag writes, no group
// messages.
const runKickPreview = async (sock) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, inactiveByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive } = scan;
  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now);

  const perGroup = [];
  for (const [groupJid, teamInfo] of teamsByJid) {
    const s = kickSettings.getEffective(groupJid);
    const inactive = inactiveByGroup.get(groupJid) || {};
    const flagMap = _state.flagged[groupJid] || {};
    const gDue = due.filter(d => d.groupJid === groupJid);
    const eligible = gDue.filter(d => !d.reason);
    const reasons = {};
    for (const d of gDue) if (d.reason) reasons[d.reason] = (reasons[d.reason] || 0) + 1;

    // Members inactive & still in roster (notice candidates), for the list
    const pmap = participantsByGroup.get(groupJid) || new Map();
    const kickList = eligible.slice(0, 25).map(d => ({
      digits: _digits(d.targetId),
      flaggedAt: d.flaggedAt,
    }));

    perGroup.push({
      jid: groupJid,
      name: _teamLabel(teamInfo),
      enabled: s.enabled,
      inactiveCount: Object.keys(inactive).length,
      flaggedCount: Object.keys(flagMap).length,
      dueCount: gDue.length,
      kickCount: eligible.length,
      cap: s.maxKicksPerCycle,
      cleared: reasons,
      kickList,
    });
  }

  const totals = perGroup.reduce((acc, g) => ({
    inactive: acc.inactive + g.inactiveCount,
    flagged: acc.flagged + g.flaggedCount,
    due: acc.due + g.dueCount,
    kicks: acc.kicks + g.kickCount,
  }), { inactive: 0, flagged: 0, due: 0, kicks: 0 });

  return {
    scannedAt: now,
    perGroup,
    totals,
    uniqueInactive: byMember.size,
    rosterHits: rosterInactive,
    maxPerCycle: kickSettings.getGlobal().maxKicksPerCycle,
  };
};

// ── Live group names ──────────────────────────────────────
// Always pull the current subject from WhatsApp so picker buttons never go
// stale when a group renames; fall back to the configured team label.
const getLiveGroupName = async (sock, groupJid) => {
  try {
    const meta = await sock.groupMetadata(groupJid);
    if (meta?.subject) return meta.subject;
  } catch (e) {} // left the group / metadata denied — fall through
  const info = _collectTeams().get(groupJid);
  return info ? _teamLabel(info) : 'Unknown group';
};

// ── Scoped single-group actions (owner button flows) ──────
// Real kick for ONE group. Honours effective enabled, cap, bot-admin,
// protection re-add guard. Kick failures keep flags; terminal states delete
// them (same as the pass).
const runGroupKick = async (sock, groupJid) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now } = scan;

  const teamInfo = teamsByJid.get(groupJid);
  if (!teamInfo) return { kicked: 0, due: 0, error: 'not a crew group anymore' };

  const s = kickSettings.getEffective(groupJid);
  if (!s.enabled) return { kicked: 0, due: 0, error: 'auto-kick is disabled for this group' };

  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, ownerDigits, botIdentity, now)
    .filter(d => d.groupJid === groupJid);
  const eligible = due.filter(d => !d.reason);

  // Safe bookkeeping: clear flags that can never lead to a kick
  for (const d of due) {
    if (!d.reason || d.reason === 'too-new') continue;
    if (_state.flagged[groupJid]) delete _state.flagged[groupJid][d.entryJid];
  }
  _saveState();

  if (!eligible.length) return { kicked: 0, due: 0 };

  const handler = require('../handler');
  const isBotAdmin = await handler.isBotAdmin(sock, groupJid).catch(() => false);
  if (!isBotAdmin) return { kicked: 0, due: eligible.length, error: 'bot is not admin in that group' };

  const pmap = participantsByGroup.get(groupJid);
  let kicked = 0;
  for (const d of eligible) {
    if (kicked >= s.maxKicksPerCycle) break;

    // Protection re-add guard — same pattern as commands/admin/kick.js
    const guardIds = [...new Set([...d.memberDigits, d.targetId])];
    for (const v of guardIds) handler._botKicked.add(v);
    setTimeout(() => { for (const v of guardIds) handler._botKicked.delete(v); }, 5000);

    try {
      // Honest: status-check — a refused kick resolved without throwing and
      // counted as kicked (flag deleted). Throw → catch keeps the flag.
      const { groupAction } = require('./groupActions');
      const kickRes = await groupAction(sock, groupJid, [d.targetId], 'remove');
      if (!kickRes.ok) throw new Error(kickRes.error || 'kick refused');
      if (pmap) for (const dd of d.memberDigits) pmap.delete(dd);
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][d.entryJid];
      _saveState();
      kicked++;
      console.log(`[INACTIVE-CHECK] AUTO-KICKED (manual) ${_digits(d.targetId)} from ${teamInfo.key || groupJid}`);
      await new Promise(r => setTimeout(r, 1500)); // pace removals — see rate-overlimit note in the hourly pass
    } catch (e) {
      console.log(`[INACTIVE-CHECK] manual kick failed for ${_digits(d.targetId)}: ${e.message}`);
    }
  }

  return { kicked, due: eligible.length, capped: kicked < eligible.length };
};

// Send the activity notice to ONE group right now (owner button).
// Same text + flag semantics as the hourly pass, but ignores cooldown —
// an explicit owner press is consent to notify. Flags keep the earliest stamp.
const sendGroupNotice = async (sock, groupJid) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, byMember, now } = scan;

  const teamInfo = teamsByJid.get(groupJid);
  if (!teamInfo) return { error: 'not a crew group anymore' };

  const s = kickSettings.getEffective(groupJid);
  if (!s.enabled) return { error: 'auto-kick is disabled for this group' };

  const pmap = participantsByGroup.get(groupJid);
  if (!pmap || pmap.size === 0) return { error: 'no roster data for that group' };

  const teamDue = _dueForGroup(groupJid, byMember, pmap);
  if (!teamDue.length) return { notified: 0 };

  const lines = teamDue.map(({ entry, info }) => {
    const num = _digits(entry.jid);
    const when = info.days !== null ? `${info.days}d` : 'never';
    const msgs = info.windowMsgs ?? info.totalMessages ?? 0;
    return `• @${num} — ${when} — ${msgs} msgs`;
  });
  const mentions = teamDue.map(({ entry }) => entry.jid);

  await sock.sendMessage(groupJid, {
    text:
      `😴 *ACTIVITY CHECK*\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} quiet for ${kickSettings.fmtDuration(s.inactiveWindow)}+:\n\n` +
      `${lines.join('\n')}` +
      `\n\n${_noticeTail(s)} ${voice.lead('neutral')}`,
    mentions,
  });

  _state.groups[groupJid] = now;
  if (!_state.flagged[groupJid]) _state.flagged[groupJid] = {};
  for (const { entry } of teamDue) {
    if (!_state.flagged[groupJid][entry.jid]) _state.flagged[groupJid][entry.jid] = now;
  }
  _saveState();

  return { notified: teamDue.length };
};

// ── Dashboard summary (cheap — no roster scan) ────────────
const getKickStateSummary = () => {
  const teamsByJid = _collectTeams();
  const global = kickSettings.getGlobal();
  const overrides = kickSettings.getOverrides();
  const per = [];
  let totalFlags = 0;
  for (const [jid, info] of teamsByJid) {
    const flags = Object.keys(_state.flagged[jid] || {}).length;
    totalFlags += flags;
    const eff = kickSettings.getEffective(jid);
    per.push({
      jid,
      name: _teamLabel(info),
      flags,
      enabled: eff.enabled,
      overridden: !!overrides[jid],
      overrideKeys: overrides[jid] ? Object.keys(overrides[jid]) : [],
    });
  }
  return {
    global,
    per,
    totalFlags,
    holdUntil: _state.holdUntil || 0,
    lastNotice: { ..._state.groups },
  };
};

// ── Purge flags (owner clean-slate) ───────────────────────
// Delete flag entries only — notice cooldowns and firstSeen stay intact.
const purgeKickFlags = (groupJid) => {
  if (groupJid) {
    delete _state.flagged[groupJid];
  } else {
    _state.flagged = {};
  }
  _saveState();
};

module.exports = {
  checkGroup,
  runProgressionCheck,
  runInactiveCheck,
  startProgressionEngine,
  stopProgressionEngine,
  getTeamRanks,
  runKickPreview,
  runGroupKick,
  sendGroupNotice,
  getLiveGroupName,
  getKickStateSummary,
  isCrewGroupJid,
  purgeKickFlags,
  _internals: { buildBotIdentity: _buildBotIdentity, isBotIdentity: _isBotIdentity },
};
