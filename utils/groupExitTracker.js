'use strict';

/**
 * Tracks the bot account's group membership transitions and correlates exits
 * with groupParticipantsUpdate('remove') calls made by this process.
 *
 * A WhatsApp participant event can prove that the bot left/was removed, but
 * only a matching successful API call can attribute that exit to this process.
 * A self-leave without a local call is deliberately reported as unknown (for
 * example, another linked device or another process using the same account).
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { logEvent } = require('./botLogger');
let buildComparableIds;
try { ({ buildComparableIds } = require('./jidHelper')); } catch (_) {
  // Keep the tracker loadable in maintenance/test environments without the
  // optional WhatsApp runtime dependencies installed.
}

const STATE_PATH = path.join(__dirname, '..', 'database', 'botGroupMembership.json');
const INTENT_TTL_MS = 10 * 60 * 1000;
const MAX_INTENTS = 200;
const wrappedSockets = new WeakSet();
let intents = [];
let state = { groups: {} };

try {
  const loaded = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  if (loaded && loaded.groups && typeof loaded.groups === 'object') state = loaded;
} catch (_) {}

function persistState() {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tempPath = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2));
    fs.renameSync(tempPath, STATE_PATH);
  } catch (error) {
    console.error('[BOT-GROUP-TRACKER] Could not persist membership state:', error.message);
  }
}

function extractJid(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  return value.id || value.jid || value.participant || value.lid || '';
}

function variants(jid) {
  if (!jid) return new Set();
  const out = new Set([String(jid)]);
  try {
    if (typeof buildComparableIds === 'function') {
      for (const item of buildComparableIds(String(jid))) out.add(item);
    }
  } catch (_) {}
  return out;
}

function digits(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function matchesBot(jid, sock) {
  const candidate = extractJid(jid);
  if (!candidate) return false;
  const selfJids = [sock?.user?.id, sock?.user?.lid].filter(Boolean);
  if (selfJids.includes(candidate)) return true;

  const targetVariants = variants(candidate);
  const targetDigits = digits(candidate);
  for (const selfJid of selfJids) {
    const selfVariants = variants(selfJid);
    if ([...targetVariants].some(v => selfVariants.has(v))) return true;
    const selfDigits = digits(selfJid);
    // Only use digits as a fallback when both sides have the same non-empty
    // identifier. LID/PN mappings are handled first by buildComparableIds.
    if (targetDigits && selfDigits && targetDigits === selfDigits) return true;
  }
  return false;
}

function getBotParticipants(update, sock) {
  return (Array.isArray(update?.participants) ? update.participants : [])
    .map(extractJid)
    .filter(jid => jid && matchesBot(jid, sock));
}

function pruneIntents(now = Date.now()) {
  intents = intents.filter(item => now - item.at <= INTENT_TTL_MS).slice(-MAX_INTENTS);
}

function matchingIntent(groupJid, participantJid, sock) {
  pruneIntents();
  const targetVariants = variants(participantJid);
  return [...intents].reverse().find(intent => {
    if (intent.groupJid !== groupJid) return false;
    const intentVariants = variants(intent.targetJid);
    return [...targetVariants].some(v => intentVariants.has(v)) ||
      (!!digits(participantJid) && digits(participantJid) === digits(intent.targetJid)) ||
      matchesBot(intent.targetJid, sock);
  }) || null;
}

function sourceStack() {
  return (new Error().stack || '')
    .split('\n')
    .slice(1)
    .filter(line => !line.includes('groupExitTracker.js') &&
      !line.includes('groupActions.js') &&
      !line.includes('trackedGroupParticipantsUpdate') &&
      !line.includes('Array.map'))
    .slice(0, 5)
    .map(line => line.trim());
}

function emit(event, data) {
  const entry = { event, ...data };
  console.log('[BOT-GROUP-TRACKER]', JSON.stringify(entry));
  logEvent('bot_group_tracker', entry);
}

/** Wrap this socket's actual Baileys method so direct calls and groupAction
 * calls are both visible when they target the bot's own PN/LID identity. */
function install(sock) {
  if (!sock || typeof sock.groupParticipantsUpdate !== 'function' || wrappedSockets.has(sock)) return;
  wrappedSockets.add(sock);

  const original = sock.groupParticipantsUpdate;
  sock.groupParticipantsUpdate = async function trackedGroupParticipantsUpdate(groupJid, participantJids, action, ...rest) {
    const targets = (Array.isArray(participantJids) ? participantJids : [participantJids]).filter(Boolean);
    const ownTargets = action === 'remove' ? targets.filter(target => matchesBot(target, sock)) : [];
    const tracked = ownTargets.map(targetJid => {
      const intent = {
        id: randomUUID(),
        at: Date.now(),
        groupJid,
        targetJid: String(targetJid),
        outcome: 'pending',
        source: sourceStack(),
      };
      intents.push(intent);
      pruneIntents();
      emit('self_remove_attempt', {
        intentId: intent.id,
        groupJid,
        targetJid: intent.targetJid,
        source: intent.source,
      });
      return intent;
    });

    try {
      const result = await original.call(this, groupJid, participantJids, action, ...rest);
      if (tracked.length) {
        const raw = Array.isArray(result) ? result[0] : result;
        const code = String(raw?.status ?? raw?.code ?? 'unknown');
        for (const intent of tracked) intent.outcome = ['200', '201'].includes(code) ? 'accepted' : `refused:${code}`;
        emit('self_remove_api_result', {
          groupJid,
          targetJids: ownTargets.map(String),
          statuses: tracked.map(intent => intent.outcome),
        });
      }
      return result;
    } catch (error) {
      for (const intent of tracked) intent.outcome = `error:${error.message}`;
      if (tracked.length) {
        emit('self_remove_api_result', {
          groupJid,
          targetJids: ownTargets.map(String),
          statuses: tracked.map(intent => intent.outcome),
        });
      }
      throw error;
    }
  };
}

/** Call before the normal group-update handler so the evidence is recorded
 * even if later handler logic throws or returns early. */
function recordParticipantUpdate(sock, update) {
  const groupJid = update?.id;
  const action = update?.action || 'unknown';
  if (!groupJid || !groupJid.endsWith('@g.us')) return false;

  const botParticipants = getBotParticipants(update, sock);
  if (!botParticipants.length) return false;

  const now = new Date().toISOString();
  const authorJid = extractJid(update.author);
  if (action === 'add') {
    const previous = state.groups[groupJid] || {};
    state.groups[groupJid] = {
      ...previous,
      lastKnownPresentAt: now,
      lastObservedAction: 'add',
      lastParticipantJid: botParticipants[0],
      missingReportedAt: null,
    };
    persistState();
    emit('self_join_observed', {
      groupJid,
      participantJids: botParticipants,
      authorJid: authorJid || null,
      botJid: sock?.user?.id || null,
      botLid: sock?.user?.lid || null,
    });
    return true;
  }

  if (action !== 'remove' && action !== 'leave') return false;

  const participantJid = botParticipants[0];
  const intent = matchingIntent(groupJid, participantJid, sock);
  let inferredReason;
  if (authorJid && !matchesBot(authorJid, sock)) inferredReason = 'another_actor_removed_bot';
  else if (intent?.outcome === 'accepted') inferredReason = 'matching_local_remove_api_accepted';
  else if (intent) inferredReason = 'exit_seen_but_local_remove_was_not_accepted';
  else if (authorJid && matchesBot(authorJid, sock)) inferredReason = 'bot_account_was_actor_but_no_local_call_seen';
  else inferredReason = 'self_leave_event_no_local_remove_call_seen';

  state.groups[groupJid] = {
    ...(state.groups[groupJid] || {}),
    lastObservedAction: action,
    lastExitAt: now,
    lastParticipantJid: participantJid,
    lastAuthorJid: authorJid || null,
    lastInferredReason: inferredReason,
    lastIntentId: intent?.id || null,
  };
  persistState();
  emit('self_exit_observed', {
    groupJid,
    action,
    participantJid,
    authorJid: authorJid || null,
    inferredReason,
    localRemoveIntent: intent ? {
      id: intent.id,
      outcome: intent.outcome,
      source: intent.source,
      targetJid: intent.targetJid,
    } : null,
    botJid: sock?.user?.id || null,
    botLid: sock?.user?.lid || null,
  });
  return true;
}

/** Verify groups where this process previously observed the bot joining. This
 * catches a missed participant update across a disconnect. Forbidden metadata
 * is recorded as inconclusive, never mislabeled as a confirmed departure. */
async function verifyKnownGroups(sock) {
  const results = [];
  for (const [groupJid, record] of Object.entries(state.groups)) {
    if (!record.lastKnownPresentAt || typeof sock?.groupMetadata !== 'function') continue;
    try {
      const metadata = await sock.groupMetadata(groupJid);
      const present = (metadata?.participants || []).some(participant =>
        matchesBot(participant?.id || participant?.jid || participant?.lid, sock));
      const checkedAt = new Date().toISOString();
      if (present) {
        state.groups[groupJid] = { ...record, lastVerifiedPresentAt: checkedAt, missingReportedAt: null };
        results.push({ groupJid, status: 'present' });
      } else {
        const alreadyReported = record.missingReportedAt;
        state.groups[groupJid] = { ...record, missingReportedAt: alreadyReported || checkedAt };
        if (!alreadyReported) {
          emit('membership_missing_after_reconnect', {
            groupJid,
            lastKnownPresentAt: record.lastKnownPresentAt,
            lastExitAt: record.lastExitAt || null,
            lastInferredReason: record.lastInferredReason || null,
            checkedAt,
            reason: 'metadata_accessible_but_bot_not_in_participants',
          });
        }
        results.push({ groupJid, status: 'missing' });
      }
    } catch (error) {
      emit('membership_check_inconclusive', {
        groupJid,
        error: error.message,
        reason: 'group_metadata_unavailable',
      });
      results.push({ groupJid, status: 'inconclusive', error: error.message });
    }
  }
  persistState();
  return results;
}

function resetForTests() {
  intents = [];
  state = { groups: {} };
  persistState();
}

module.exports = { install, recordParticipantUpdate, verifyKnownGroups, matchesBot, resetForTests };
