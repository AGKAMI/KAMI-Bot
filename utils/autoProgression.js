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
let _progressionStartupTimeout = null;
let _inactiveStartupTimeout = null;
let _activityCoverageSince = Date.now();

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
  if (_progressionStartupTimeout) clearTimeout(_progressionStartupTimeout);
  if (_inactiveStartupTimeout) clearTimeout(_inactiveStartupTimeout);
  _activityCoverageSince = Date.now();

  console.log(`[AUTO-PROGRESSION] Engine started (checking every ${CHECK_INTERVAL / 60000} min)`);

  // Run progression check after 5 minutes (give bot time to settle), then hourly
  _progressionStartupTimeout = setTimeout(() => runProgressionCheck(sock).catch(e => console.error('[AUTO-PROGRESSION] startup check failed:', e.message)), 5 * 60 * 1000);
  _progressionInterval = setInterval(() => runProgressionCheck(sock).catch(e => console.error('[AUTO-PROGRESSION] scheduled check failed:', e.message)), CHECK_INTERVAL);

  // Inactive notices — scan hourly + 5 min after startup, but each group's
  // NOTICE fires at most every noticeCooldown (persisted per-group cooldown in
  // _state.groups). The short scan cadence is restart-proof: frequent
  // restarts reset intervals, but the persisted cooldown + the next hourly
  // scan still catch expiry within an hour. A weekly-only interval would
  // starve under frequent restarts.
  _inactiveStartupTimeout = setTimeout(() => runInactiveCheck(sock).catch(e => console.error('[INACTIVE-CHECK] startup scan failed:', e.message)), 5 * 60 * 1000);
  _inactiveInterval = setInterval(() => runInactiveCheck(sock).catch(e => console.error('[INACTIVE-CHECK] scheduled scan failed:', e.message)), CHECK_INTERVAL);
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
  if (_progressionStartupTimeout) { clearTimeout(_progressionStartupTimeout); _progressionStartupTimeout = null; }
  if (_inactiveStartupTimeout) { clearTimeout(_inactiveStartupTimeout); _inactiveStartupTimeout = null; }
  console.log('[AUTO-PROGRESSION] Engine stopped');
};

// ── Inactive Member Notices & Auto-Kick ───────────────────
// Policy: quiet ≥ inactiveWindow → a successful qualifying notice creates a
// flag and starts grace; kick only after grace elapses. Notice cooldown may
// delay the first flag, and zero-grace still requires a delivered notice.
// Policy comes from utils/kickSettings.js — hot-reloaded every pass:
//   effective = defaults ← global ← per-group override
// Knobs: enabled, inactiveWindow, gracePeriod, minMessages,
//        noticeCooldown (per-group) + maxKicksPerCycle (per-group cap).
const kickSettings = require('./kickSettings');
const fs = require('fs');
const path = require('path');
const ALERT_DB = path.join(__dirname, '..', 'database', 'inactiveAlerts.json');

// v3 state: flags begin only after a successfully delivered notice.
let _state = { schemaVersion: 3, groups: {}, flagged: {}, holdUntil: 0 };

const _saveState = () => {
  const tempPath = `${ALERT_DB}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(_state, null, 2));
    fs.renameSync(tempPath, ALERT_DB);
  } catch (e) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    console.error('[INACTIVE-CHECK] Could not persist alert state:', e.message);
  }
};
const _loadState = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(ALERT_DB, 'utf8'));
    if (raw && typeof raw === 'object' && (raw.groups || raw.flagged)) {
      _state = {
        schemaVersion: 3,
        groups: raw.groups || {},
        // Older versions started the grace timer before/without a notice.
        // Discard those untrusted flags; members will be re-notified safely.
        flagged: raw.schemaVersion === 3 ? (raw.flagged || {}) : {},
        holdUntil: raw.holdUntil || 0,
      };
      if (raw.schemaVersion !== 3) _saveState();
      return;
    }
  } catch (e) {} // no file yet
  // Fresh start — or legacy v1 format ({ jid: ts }).
  _state = { schemaVersion: 3, groups: {}, flagged: {}, holdUntil: Date.now() };
  _saveState();
};
_loadState();

// ── Bulk-message safety ───────────────────────────────────
// Group notices only — never DMs (cold DMs to non-contacts got all three
// accounts restricted even at 5/cycle). Max 5 group notices per hourly cycle.
const MAX_NOTICES_PER_CYCLE = 5;
const MAX_TOTAL_KICKS_PER_CYCLE = 25;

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

const _sameMemberIdentity = (left, right) => {
  if (!left || !right) return false;
  const leftVariants = new Set([String(left), ...buildComparableIds(String(left)).map(String)]);
  const rightVariants = [String(right), ...buildComparableIds(String(right)).map(String)];
  if (rightVariants.some(variant => leftVariants.has(variant))) return true;
  const leftServer = String(left).split('@').pop();
  const rightServer = String(right).split('@').pop();
  return leftServer === rightServer && _digits(left) === _digits(right);
};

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

const _graceInstruction = settings => {
  if (!settings.gracePeriod) return '_Still below the activity threshold = removed on this scan_';
  const activityAction = settings.minMessages > 1
    ? `reach ${settings.minMessages} messages in the activity window`
    : 'send a message';
  return `_${activityAction} within ${kickSettings.fmtDuration(settings.gracePeriod)} or you'll be removed automatically_`;
};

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
const _inactiveFromActivity = (groupJid, activity, s, now, groupStats) => {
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
    const digits = database.canonicalNumber(jid) || _digits(jid);
    if (digits && ownerDigits.has(digits)) continue; // exclude owner numbers
    const windowMessages = database.getMessagesInWindow(groupJid, jid, windowDays, groupStats);
    if (s.minMessages <= 1) {
      if (!data.lastActive || data.lastActive < cutoff) inactive[jid] = { ...data, windowMsgs: windowMessages };
    } else if (windowMessages < s.minMessages) {
      inactive[jid] = { ...data, windowMsgs: windowMessages };
    }
  }
  return inactive;
};

// ── Dry-run due computation (shared by kick pass + preview) ──
// reason === null → eligible for removal; otherwise why it's excluded.
const _computeDueFlags = (
  teamsByJid, participantsByGroup, inactiveByGroup, activityReadyByGroup,
  adminDigitsByGroup, ownerDigits, botIdentity, now,
) => {
  const out = [];
  for (const [groupJid, flags] of Object.entries(_state.flagged)) {
    const teamInfo = teamsByJid.get(groupJid);
    if (!teamInfo || !kickSettings.getEffective(groupJid).enabled) continue;
    // Untrusted/missing activity data pauses both kicks and flag cleanup. Never
    // interpret an unreadable stats file as proof that a member was active.
    if (!activityReadyByGroup.get(groupJid)) continue;
    const pmap = participantsByGroup.get(groupJid);
    if (!pmap || !pmap.size) continue;

    const inactiveDigits = new Set();
    for (const jid of Object.keys(inactiveByGroup.get(groupJid) || {})) {
      for (const variant of buildComparableIds(jid)) {
        const digit = _digits(variant);
        if (digit) inactiveDigits.add(digit);
      }
    }

    const adminDigits = adminDigitsByGroup.get(groupJid) || new Set();
    const seenTargets = new Set();
    const teamName = _teamLabel(teamInfo);
    for (const [entryJid, flaggedAt] of Object.entries(flags || {})) {
      const variants = buildComparableIds(entryJid);
      const memberDigits = [...new Set(variants.map(_digits).filter(Boolean))];
      const targetId = memberDigits.map(digit => pmap.get(digit)).find(Boolean);
      let reason = null;
      if (_isBotIdentity(entryJid, botIdentity) || _isBotIdentity(targetId, botIdentity)) reason = 'bot';
      else if (!targetId) reason = 'left';
      else if (memberDigits.some(digit => adminDigits.has(digit))) reason = 'admin';
      else if (!memberDigits.some(digit => inactiveDigits.has(digit))) reason = 'active';
      else if (memberDigits.some(digit => ownerDigits.has(digit))) reason = 'owner';
      else if (variants.some(variant => database.isOwnerProtected(groupJid, variant))) reason = 'protected';
      else {
        const seen = kickSettings.getFirstSeen(groupJid, memberDigits);
        if (!seen || now - seen.first < kickSettings.getEffective(groupJid).inactiveWindow) reason = 'too-new';
      }

      // PN/LID aliases can leave multiple persisted flags for one roster member.
      // Only keep the first canonical target in this pass.
      const targetKey = targetId ? String(targetId) : null;
      if (!reason && targetKey && seenTargets.has(targetKey)) reason = 'duplicate';
      if (!reason && targetKey) seenTargets.add(targetKey);

      out.push({
        groupJid, entryJid, flaggedAt, targetId, memberDigits, reason, teamInfo, teamName,
        graceElapsed: now - Number(flaggedAt) >= kickSettings.getEffective(groupJid).gracePeriod,
        s: kickSettings.getEffective(groupJid),
      });
    }
  }
  return out;
};

// ── Auto-kick pass ────────────────────────────────────────
// Flag bookkeeping (left/active/owner/protected) always runs. Actual removals
// honour: effective enabled, bot-admin, maxKicksPerCycle (per-group).
// Kick FAILURES keep flags (retry next cycle); terminal states delete them.
const _runKickPass = async (sock, teamsByJid, participantsByGroup, inactiveByGroup, activityReadyByGroup, adminDigitsByGroup, ownerDigits, botIdentity, now) => {
  const handler = require('../handler');
  let kicked = 0;

  // Group no longer a crew group — drop its flags
  for (const groupJid of Object.keys(_state.flagged)) {
    if (!teamsByJid.has(groupJid)) {
      delete _state.flagged[groupJid];
      _saveState();
    }
  }

  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, activityReadyByGroup, adminDigitsByGroup, ownerDigits, botIdentity, now);
  const eligible = due.filter(d => !d.reason && d.graceElapsed);

  // Safe bookkeeping: clear flags that can never lead to a kick
  for (const d of due) {
    if (!d.reason) continue;
    if (['protected', 'bot', 'admin', 'duplicate'].includes(d.reason)) {
      console.log(`[INACTIVE-CHECK] AUTO-KICK skipped ${d.memberDigits[0] || d.entryJid} — ${d.reason}`);
    }
    if (_state.flagged[d.groupJid]) delete _state.flagged[d.groupJid][d.entryJid];
    _saveState();
  }

  const botAdminCache = new Map();
  const kickedByGroup = new Map();
  const capped = new Set();
  let globalCapLogged = false;
  for (const d of due) {
    if (d.reason || !d.graceElapsed) continue;
    if (kicked >= MAX_TOTAL_KICKS_PER_CYCLE) {
      if (!globalCapLogged) console.warn(`[INACTIVE-CHECK] Global kick cap reached (${MAX_TOTAL_KICKS_PER_CYCLE}/cycle); remaining eligible removals deferred`);
      globalCapLogged = true;
      break;
    }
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

    // Last-moment fail-closed check: a member may have spoken after the scan,
    // lost admin protection, left, or had their settings changed while earlier
    // groups were being processed. Flush pending message counts before acting.
    const currentSettings = kickSettings.getEffective(groupJid);
    if (!currentSettings.enabled || Date.now() - Number(flaggedAt) < currentSettings.gracePeriod) continue;
    let freshStats;
    try {
      if (require('./groupstats').flushPending() === false) continue;
      freshStats = database.getGroupMemberActivitySnapshot(groupJid);
    } catch (error) {
      console.error(`[INACTIVE-CHECK] Final activity check failed for ${targetId}:`, error.message);
      continue;
    }
    if (!freshStats.ok || !freshStats.available) {
      console.warn(`[INACTIVE-CHECK] Refusing kick for ${targetId}: fresh activity data unavailable`);
      continue;
    }
    const freshInactive = _inactiveFromActivity(
      groupJid, freshStats.members, currentSettings, Date.now(), freshStats.groupStats,
    );
    const stillInactiveJid = Object.keys(freshInactive).find(jid => _sameMemberIdentity(jid, targetId));
    if (!stillInactiveJid) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      console.log(`[INACTIVE-CHECK] Cancelled kick for ${targetId}: activity recovered or threshold no longer met`);
      continue;
    }

    let liveMeta;
    try { liveMeta = await sock.groupMetadata(groupJid); }
    catch (error) {
      console.warn(`[INACTIVE-CHECK] Refusing kick for ${targetId}: group roster unavailable (${error.message})`);
      continue;
    }
    const liveParticipant = (liveMeta?.participants || []).find(participant =>
      _sameMemberIdentity(participant?.id || participant?.jid || participant?.lid || participant?.participant, targetId));
    if (!liveParticipant) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      continue;
    }
    const liveIdentity = liveParticipant.id || liveParticipant.jid || liveParticipant.lid || targetId;
    const liveMemberDigits = [...new Set(buildComparableIds(liveIdentity).map(_digits).filter(Boolean))];
    const liveTenure = kickSettings.getFirstSeen(groupJid, liveMemberDigits);
    if (!liveTenure || Date.now() - liveTenure.first < currentSettings.inactiveWindow) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      console.log(`[INACTIVE-CHECK] Cancelled kick for ${targetId}: group tenure is no longer sufficient`);
      continue;
    }
    if (liveParticipant.admin === 'admin' || liveParticipant.admin === 'superadmin' || liveParticipant.isAdmin === true) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      continue;
    }
    const liveDigits = database.canonicalNumber(liveIdentity);
    if (_isBotIdentity(targetId, botIdentity) || _isBotIdentity(liveIdentity, botIdentity) || ownerDigits.has(liveDigits) ||
        buildComparableIds(liveIdentity).some(variant => database.isOwnerProtected(groupJid, variant))) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      continue;
    }
    const actionTargetId = liveParticipant.id || liveParticipant.jid || liveParticipant.lid || targetId;

    // Protection re-add guard — same pattern as commands/admin/kick.js
    const guardIds = [...new Set([...memberDigits, actionTargetId])];
    for (const v of guardIds) handler._botKicked.add(v);
    setTimeout(() => { for (const v of guardIds) handler._botKicked.delete(v); }, 5000);

    try {
      // Honest: refused kicks resolve without throwing — a non-200 used to
      // fall through as success (flag deleted + "Removed from" claimed).
      // Throw into the existing catch so the flag is KEPT (documented policy).
      const { groupAction } = require('./groupActions');
      const kickRes = await groupAction(sock, groupJid, [actionTargetId], 'remove');
      if (!kickRes.ok) throw new Error(kickRes.error || 'kick refused');
      const pmap = participantsByGroup.get(groupJid);
      if (pmap) for (const dd of memberDigits) pmap.delete(dd); // don't mention them in today's notice
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][entryJid];
      _saveState();
      kicked++;
      kickedByGroup.set(groupJid, (kickedByGroup.get(groupJid) || 0) + 1);

      const when = fmtDate(flaggedAt);
      console.log(`[INACTIVE-CHECK] AUTO-KICKED ${_digits(actionTargetId)} from ${teamInfo.key || groupJid} (flagged ${when})`);
      const graceBit = currentSettings.gracePeriod > 0 ? `, still inactive after ${kickSettings.fmtDuration(currentSettings.gracePeriod)}` : ', instant grace was configured';
      await sock.sendMessage(groupJid, {
        text:
          `🗑️ *AUTO-KICK*\n\n` +
          `@${_digits(actionTargetId)} — got warned ${when}${graceBit}\n` +
          `Removed from *${teamName}*`,
        mentions: [actionTargetId],
      }).catch(() => {});
      // Pace removals — back-to-back kicks+messages trip WA rate-overlimit (429)
      await new Promise(r => setTimeout(r, 2000));
    } catch (e) {
      console.error(`[INACTIVE-CHECK] Auto-kick failed in ${groupJid} for ${actionTargetId}:`, e.message);
      // Keep flag — retry next cycle
    }
  }
  return kicked;
};

// ── Shared scan: roster + inactive + firstSeen + byMember ──
const _scanAll = async (sock) => {
  let statsFlushOk = true;
  try { statsFlushOk = require('./groupstats').flushPending() !== false; }
  catch (error) {
    statsFlushOk = false;
    console.error('[INACTIVE-CHECK] Could not flush pending activity stats:', error.message);
  }

  const teamsByJid = _collectTeams();
  const ownerDigits = new Set((config.ownerNumber || []).map(database.canonicalNumber).filter(Boolean));
  const botIdentity = _buildBotIdentity(sock);
  const now = Date.now();

  // Member-centric: identity → { jid, inactiveGroups[], roles[] }
  const byMember = new Map();
  const findEntry = (jid) => {
    for (const v of buildComparableIds(jid)) if (byMember.has(v)) return byMember.get(v);
    return null;
  };
  const indexEntry = (entry, jid) => {
    for (const v of buildComparableIds(jid)) byMember.set(v, entry);
  };

  let rosterInactive = 0;
  const participantsByGroup = new Map();
  const adminDigitsByGroup = new Map();
  const inactiveByGroup = new Map();
  const activityReadyByGroup = new Map();

  for (const [groupJid, teamInfo] of teamsByJid) {
    try {
      const settings = kickSettings.getEffective(groupJid);
      const snapshot = statsFlushOk
        ? database.getGroupMemberActivitySnapshot(groupJid)
        : { ok: false, available: false, members: {}, groupStats: null, error: 'pending stats flush failed' };
      const statsAvailable = snapshot.ok && snapshot.available;
      const activity = statsAvailable ? snapshot.members : {};
      const teamName = _teamLabel(teamInfo);

      // Only consider current participants; activity history may include leavers.
      const meta = await sock.groupMetadata(groupJid).catch(() => null);
      if (!meta || !Array.isArray(meta.participants)) {
        activityReadyByGroup.set(groupJid, false);
        inactiveByGroup.set(groupJid, {});
        continue;
      }

      const pmap = new Map();
      const memberVariants = [];
      const adminDigits = new Set();
      for (const participant of meta.participants) {
        const jid = participant?.id || participant?.jid || participant?.lid || participant?.participant;
        if (!jid) continue;
        const variants = buildComparableIds(jid);
        const digits = [...new Set(variants.map(_digits).filter(Boolean))];
        for (const digit of digits) if (!pmap.has(digit)) pmap.set(digit, jid);
        memberVariants.push(digits);
        if (participant.admin === 'admin' || participant.admin === 'superadmin' || participant.isAdmin === true) {
          for (const digit of digits) adminDigits.add(digit);
        }
      }
      participantsByGroup.set(groupJid, pmap);
      adminDigitsByGroup.set(groupJid, adminDigits);

      // Keep tenure separate per group; old global firstSeen records are not
      // proof that this member has been in THIS group for the whole window.
      kickSettings.ensureFirstSeen(groupJid, memberVariants, now);

      const coverageReady = now - _activityCoverageSince >= settings.inactiveWindow;
      const groupReady = statsAvailable && coverageReady;
      activityReadyByGroup.set(groupJid, groupReady);
      if (!groupReady) {
        inactiveByGroup.set(groupJid, {});
        console.warn(`[INACTIVE-CHECK] Auto-kick paused in ${teamInfo.key || groupJid}: ${!statsAvailable ? `activity stats unavailable${snapshot.error ? ` (${snapshot.error})` : ''}` : 'not enough continuous tracking coverage yet'}`);
        continue;
      }

      const rawInactive = _inactiveFromActivity(
        groupJid, activity, settings, now, snapshot.groupStats,
      );
      const eligibleInactive = {};
      for (const [jid, data] of Object.entries(rawInactive)) {
        rosterInactive++;
        const num = _digits(jid);
        if (_isBotIdentity(jid, botIdentity)) continue;
        if (num && ownerDigits.has(num)) continue;

        const memberDigits = [...new Set(buildComparableIds(jid).map(_digits).filter(Boolean))];
        if (!memberDigits.some(digit => pmap.has(digit))) continue;
        // Never auto-kick or nag group admins; owner can remove them manually.
        if (memberDigits.some(digit => adminDigits.has(digit))) continue;

        const firstSeen = kickSettings.getFirstSeen(groupJid, memberDigits);
        if (!firstSeen || now - firstSeen.first < settings.inactiveWindow) continue;
        eligibleInactive[jid] = data;

        const days = data.lastActive
          ? Math.floor((now - data.lastActive) / _dayMs)
          : null;
        let entry = findEntry(jid);
        if (!entry) {
          entry = { jid, inactiveGroups: [] };
          indexEntry(entry, jid);
        }
        if (!entry.inactiveGroups.some(group => group.groupJid === groupJid)) {
          entry.inactiveGroups.push({
            groupJid,
            teamName,
            days,
            lastActive: data.lastActive || null,
            totalMessages: data.totalMessages || 0,
            windowMsgs: data.windowMsgs,
            minMessages: settings.minMessages,
            role: data.role || 'member',
          });
        }
      }
      inactiveByGroup.set(groupJid, eligibleInactive);
    } catch (error) {
      activityReadyByGroup.set(groupJid, false);
      inactiveByGroup.set(groupJid, {});
      console.error(`[INACTIVE-CHECK] Error scanning ${teamInfo.key || groupJid}:`, error.message);
    }
  }

  kickSettings.pruneFirstSeen(now);
  return {
    teamsByJid, participantsByGroup, adminDigitsByGroup, inactiveByGroup,
    activityReadyByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive,
  };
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

const _runInactiveCheckOnce = async (sock) => {
  console.log('[INACTIVE-CHECK] Scanning all crew groups (cross-group)...');
  const scan = await _scanAll(sock);
  const {
    teamsByJid, participantsByGroup, adminDigitsByGroup, inactiveByGroup,
    activityReadyByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive,
  } = scan;

  // Deliver the qualifying inactivity notice BEFORE starting grace. The flag
  // is persisted only after sendMessage resolves; capped/failed groups do not
  // silently accrue grace while waiting to be notified.
  let noticesSent = 0;
  let nudgedMembers = 0;
  let groupsInCooldown = 0;
  let groupsDisabled = 0;
  for (const [groupJid, teamInfo] of teamsByJid) {
    if (noticesSent >= MAX_NOTICES_PER_CYCLE) break;
    try {
      const settings = kickSettings.getEffective(groupJid);
      if (!settings.enabled) {
        groupsDisabled++;
        if (_state.flagged[groupJid]) {
          delete _state.flagged[groupJid];
          _saveState();
        }
        continue;
      }
      if (!activityReadyByGroup.get(groupJid)) continue;

      const lastNoticeAt = _state.groups[groupJid] ?? _state.holdUntil ?? 0;
      if (now - lastNoticeAt < settings.noticeCooldown) { groupsInCooldown++; continue; }
      const pmap = participantsByGroup.get(groupJid);
      if (!pmap || !pmap.size) continue;

      const teamDue = _dueForGroup(groupJid, byMember, pmap);
      if (!teamDue.length) continue;
      const lines = teamDue.map(({ entry, info }) => {
        const when = info.days !== null ? `${info.days}d ago` : 'never';
        const msgs = info.windowMsgs ?? info.totalMessages ?? 0;
        const jidStr = String(entry.jid);
        const display = jidStr.includes('@lid') ? _digits(entry.jid) : mention(entry.jid);
        return `• ${display} — last msg: ${when} — ${msgs} msgs`;
      });
      const heading = settings.minMessages > 1
        ? `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} below ${settings.minMessages} messages in ${kickSettings.fmtDuration(settings.inactiveWindow)}:`
        : `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} inactive for ${kickSettings.fmtDuration(settings.inactiveWindow)}+:`;

      await sock.sendMessage(groupJid, {
        text:
          `😴 *ACTIVITY CHECK*\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `${heading}\n\n` +
          `${lines.join('\n')}` +
          `\n\n${_graceInstruction(settings)} ${voice.lead('neutral')}`,
        mentions: teamDue.map(({ entry }) => entry.jid),
      });

      _state.groups[groupJid] = now;
      if (!_state.flagged[groupJid]) _state.flagged[groupJid] = {};
      for (const { entry } of teamDue) {
        if (!_state.flagged[groupJid][entry.jid]) _state.flagged[groupJid][entry.jid] = now;
      }
      _saveState();
      noticesSent++;
      nudgedMembers += teamDue.length;
      await new Promise(resolve => setTimeout(resolve, 3000));
    } catch (error) {
      console.error(`[INACTIVE-CHECK] notice pass failed for ${groupJid}: ${error.message}`);
    }
  }

  // This pass also clears flags for members who became active, left, became an
  // admin/protected member, or were duplicated through PN/LID identity changes.
  const kicked = await _runKickPass(
    sock, teamsByJid, participantsByGroup, inactiveByGroup,
    activityReadyByGroup, adminDigitsByGroup, ownerDigits, botIdentity, now,
  );

  console.log(
    `[INACTIVE-CHECK] Done: ${noticesSent} group notice(s), ${nudgedMembers} members notified, ` +
    `${groupsInCooldown} group(s) in notice cooldown, ${groupsDisabled} disabled, ${kicked} auto-kicked, ` +
    `${byMember.size} unique inactive members (from ${rosterInactive} roster hits) across ${teamsByJid.size} groups`
  );
};

let _inactivityActionBusy = false;
const runInactiveCheck = async (sock) => {
  if (_inactivityActionBusy) {
    console.warn('[INACTIVE-CHECK] Skipping overlapping run; another inactivity action is active');
    return { skipped: true, reason: 'action_already_running' };
  }
  _inactivityActionBusy = true;
  try { return await _runInactiveCheckOnce(sock); }
  finally { _inactivityActionBusy = false; }
};

// ── Preview (dry run) ─────────────────────────────────────
// Owner-only from the command side. No removals, no flag writes, no group
// messages.
const runKickPreview = async (sock) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, adminDigitsByGroup, inactiveByGroup, activityReadyByGroup, byMember, ownerDigits, botIdentity, now, rosterInactive } = scan;
  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, activityReadyByGroup, adminDigitsByGroup, ownerDigits, botIdentity, now);

  const perGroup = [];
  for (const [groupJid, teamInfo] of teamsByJid) {
    const s = kickSettings.getEffective(groupJid);
    const inactive = inactiveByGroup.get(groupJid) || {};
    const flagMap = _state.flagged[groupJid] || {};
    const gDue = due.filter(d => d.groupJid === groupJid);
    const eligible = gDue.filter(d => !d.reason && d.graceElapsed);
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
const _runGroupKickOnce = async (sock, groupJid) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, adminDigitsByGroup, inactiveByGroup, activityReadyByGroup, ownerDigits, botIdentity, now } = scan;

  const teamInfo = teamsByJid.get(groupJid);
  if (!teamInfo) return { kicked: 0, due: 0, error: 'not a crew group anymore' };

  const s = kickSettings.getEffective(groupJid);
  if (!s.enabled) return { kicked: 0, due: 0, error: 'auto-kick is disabled for this group' };

  if (!activityReadyByGroup.get(groupJid)) return { kicked: 0, due: 0, error: 'activity history is unavailable or not fully observed' };
  const due = _computeDueFlags(teamsByJid, participantsByGroup, inactiveByGroup, activityReadyByGroup, adminDigitsByGroup, ownerDigits, botIdentity, now)
    .filter(d => d.groupJid === groupJid);
  const eligible = due.filter(d => !d.reason && d.graceElapsed);

  // Safe bookkeeping: clear flags that can never lead to a kick
  for (const d of due) {
    if (!d.reason) continue;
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

    // Owner-triggered removal still gets the same fail-closed, last-moment
    // activity/roster/tenure checks as the scheduled pass.
    const currentSettings = kickSettings.getEffective(groupJid);
    if (!currentSettings.enabled || Date.now() - Number(d.flaggedAt) < currentSettings.gracePeriod) continue;
    let freshStats;
    try {
      if (require('./groupstats').flushPending() === false) continue;
      freshStats = database.getGroupMemberActivitySnapshot(groupJid);
    } catch (error) {
      console.error(`[INACTIVE-CHECK] Final activity check failed for ${d.targetId}:`, error.message);
      continue;
    }
    if (!freshStats.ok || !freshStats.available) continue;
    const freshInactive = _inactiveFromActivity(
      groupJid, freshStats.members, currentSettings, Date.now(), freshStats.groupStats,
    );
    if (!Object.keys(freshInactive).some(jid => _sameMemberIdentity(jid, d.targetId))) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][d.entryJid];
      _saveState();
      continue;
    }
    let liveMeta;
    try { liveMeta = await sock.groupMetadata(groupJid); }
    catch (error) {
      console.warn(`[INACTIVE-CHECK] Refusing manual kick for ${d.targetId}: group roster unavailable (${error.message})`);
      continue;
    }
    const liveParticipant = (liveMeta?.participants || []).find(participant =>
      _sameMemberIdentity(participant?.id || participant?.jid || participant?.lid || participant?.participant, d.targetId));
    if (!liveParticipant) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][d.entryJid];
      _saveState();
      continue;
    }
    const liveIdentity = liveParticipant.id || liveParticipant.jid || liveParticipant.lid || d.targetId;
    const liveDigits = database.canonicalNumber(liveIdentity);
    const liveMemberDigits = [...new Set(buildComparableIds(liveIdentity).map(_digits).filter(Boolean))];
    const liveTenure = kickSettings.getFirstSeen(groupJid, liveMemberDigits);
    const protectedMember = liveParticipant.admin === 'admin' || liveParticipant.admin === 'superadmin' ||
      liveParticipant.isAdmin === true || !liveTenure ||
      Date.now() - liveTenure.first < currentSettings.inactiveWindow ||
      _isBotIdentity(liveIdentity, botIdentity) || ownerDigits.has(liveDigits) ||
      buildComparableIds(liveIdentity).some(variant => database.isOwnerProtected(groupJid, variant));
    if (protectedMember) {
      if (_state.flagged[groupJid]) delete _state.flagged[groupJid][d.entryJid];
      _saveState();
      continue;
    }
    const actionTargetId = liveIdentity;

    // Protection re-add guard — same pattern as commands/admin/kick.js
    const guardIds = [...new Set([...d.memberDigits, actionTargetId])];
    for (const v of guardIds) handler._botKicked.add(v);
    setTimeout(() => { for (const v of guardIds) handler._botKicked.delete(v); }, 5000);

    try {
      // Honest: status-check — a refused kick resolved without throwing and
      // counted as kicked (flag deleted). Throw → catch keeps the flag.
      const { groupAction } = require('./groupActions');
      const kickRes = await groupAction(sock, groupJid, [actionTargetId], 'remove');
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

const runGroupKick = async (sock, groupJid) => {
  if (_inactivityActionBusy) return { kicked: 0, due: 0, error: 'another inactivity action is running' };
  _inactivityActionBusy = true;
  try { return await _runGroupKickOnce(sock, groupJid); }
  finally { _inactivityActionBusy = false; }
};

// Send the activity notice to ONE group right now (owner button).
// Same text + flag semantics as the hourly pass, but ignores cooldown —
// an explicit owner press is consent to notify. Flags keep the earliest stamp.
const _sendGroupNoticeOnce = async (sock, groupJid) => {
  const scan = await _scanAll(sock);
  const { teamsByJid, participantsByGroup, byMember, activityReadyByGroup, now } = scan;

  const teamInfo = teamsByJid.get(groupJid);
  if (!teamInfo) return { error: 'not a crew group anymore' };

  const s = kickSettings.getEffective(groupJid);
  if (!s.enabled) return { error: 'auto-kick is disabled for this group' };
  if (!activityReadyByGroup.get(groupJid)) return { error: 'activity history is unavailable or not fully observed' };

  const pmap = participantsByGroup.get(groupJid);
  if (!pmap || pmap.size === 0) return { error: 'no roster data for that group' };

  const teamDue = _dueForGroup(groupJid, byMember, pmap);
  if (!teamDue.length) return { notified: 0 };

  const lines = teamDue.map(({ entry, info }) => {
    const when = info.days !== null ? `${info.days}d ago` : 'never';
    const msgs = info.windowMsgs ?? info.totalMessages ?? 0;
    const jidStr = String(entry.jid);
    const display = jidStr.includes('@lid') ? _digits(entry.jid) : mention(entry.jid);
    return `• ${display} — last msg: ${when} — ${msgs} msgs`;
  });
  const heading = s.minMessages > 1
    ? `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} below ${s.minMessages} messages in ${kickSettings.fmtDuration(s.inactiveWindow)}:`
    : `*${teamDue.length}* member${teamDue.length === 1 ? '' : 's'} inactive for ${kickSettings.fmtDuration(s.inactiveWindow)}+:`;
  const mentions = teamDue.map(({ entry }) => entry.jid);

  await sock.sendMessage(groupJid, {
    text:
      `😴 *ACTIVITY CHECK*\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `${heading}\n\n` +
      `${lines.join('\n')}` +
      `\n\n${_graceInstruction(s)} ${voice.lead('neutral')}`,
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

const sendGroupNotice = async (sock, groupJid) => {
  if (_inactivityActionBusy) return { error: 'another inactivity action is running' };
  _inactivityActionBusy = true;
  try { return await _sendGroupNoticeOnce(sock, groupJid); }
  finally { _inactivityActionBusy = false; }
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
  _internals: {
    buildBotIdentity: _buildBotIdentity,
    isBotIdentity: _isBotIdentity,
    sameMemberIdentity: _sameMemberIdentity,
    inactiveFromActivity: _inactiveFromActivity,
  },
};
