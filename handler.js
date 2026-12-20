/**
 * Message Handler - Processes incoming messages and executes commands
 */

const config = require('./config');
const database = require('./database');
const { loadCommands } = require('./utils/commandLoader');
const { addMessage } = require('./utils/groupstats');
const { jidDecode, jidEncode } = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { bold, italic, mention, pick, line, greet, lekker, closer, SLANG, voice } = require('./utils/format');
const { buildImage } = require('./utils/imageText');
const { handleButtonResponse, requireAdmin } = require('./utils/buttonHelper');
const { hasActiveSession, getApplicantState, sendProgressiveResponse } = require('./commands/crew/applyInteractive');
// Event wizard — static require so its onButton handlers register at boot
// (lazy require would leave ewiz:/evrsvp: taps unroutable until first command)
const eventWizard = require('./commands/crew/eventWizard');
// Protection re-add offers — static require so protect:back:/protect:pass:
// button taps are routable from boot (see utils/protectionDm.js)
const protectionDm = require('./utils/protectionDm');
// Join gate — security-group membership gatekeeper (ledger + grace)
const joinGate = require('./utils/joinGate');
// Honest group-participant outcomes (status codes — no-throw ≠ success)
const { groupAction } = require('./utils/groupActions');
const { runWithReactions, stageEmoji, classifyReply } = require('./utils/progressReaction');
const { updateBlockStatusSafe, ownerDmTargets } = require('./utils/jidHelper');
const { resetFirstSeen } = require('./utils/kickSettings');
const nameCache = require('./utils/nameCache');
const { fmtDate, fmtTime } = require('./utils/sast');

// All admin command buttons are admin-only
requireAdmin('admin');

// Generic Again/replay dispatcher — registers the 'again:' prefix handler
require('./utils/againDispatch');

// Final verdict reaction for requests that never reach the command's own
// reaction lifecycle (permission gates, DM blockers, slowmode, unknown
// commands). 🚫 = not allowed, ❌ = failed. Honours progressReactions so
// turning the feature off silences these too. Fire-and-forget.
const verdictReact = (sock, from, msg, emoji) => {
  if (!config.progressReactions || !msg?.key) return;
  try {
    sock.sendMessage(from, { react: { text: emoji, key: msg.key } }).catch(() => {});
  } catch (e) { /* reaction is never worth failing the flow over */ }
};

// Slowmode enforcement (in-memory cooldown tracking)
let slowmodeModule;
try {
  slowmodeModule = require('./commands/admin/slowmode');
} catch (e) { /* slowmode not available */ }

// AFK module
let afkModule;
try {
  afkModule = require('./commands/general/afk');
} catch (e) { /* afk not available */ }

// Antiflood tracking (in-memory)
const floodTracker = new Map(); // key: `group:sender` -> { count, firstMsgTime }

// Group metadata cache to prevent rate limiting
const groupMetadataCache = new Map();
const CACHE_TTL = 60000; // 1 minute cache

// Cleanup stale entries periodically (prevents memory leaks on long-running bots)
setInterval(() => {
  const now = Date.now();
  // floodTracker: clear entries older than 5 minutes
  for (const [key, val] of floodTracker) {
    if (now - val.firstMsgTime > 300000) floodTracker.delete(key);
  }
  // groupMetadataCache: clear entries older than 5 minutes
  for (const [key, val] of groupMetadataCache) {
    if (now - val.timestamp > 300000) groupMetadataCache.delete(key);
  }
  // lidMappingCache: clear entirely (entries don't have timestamps, small cache)
  lidMappingCache.clear();
  // Also clear the shared jidHelper cache — its negative lookups (missing
  // mapping file cached as null) were pinned for the whole process lifetime,
  // so a user whose mapping file appeared after first lookup stayed unresolvable.
  try { require('./utils/jidHelper').clearLidCache(); } catch (e) { /* helper optional */ }
  // Bot action sets are "skip once" flags — keep them small but don't wipe entirely
  // Only prune if they've grown unbounded (indicates a bug in cleanup logic)
  if (_botDemoted.size > 500) _botDemoted.clear();
  if (_botKicked.size > 500) _botKicked.clear();
}, 300000).unref(); // every 5 minutes

// Load all commands
const commands = loadCommands();

// Unwrap WhatsApp containers (ephemeral, view once, etc.)
const getMessageContent = (msg) => {
  if (!msg || !msg.message) return null;
  
  let m = msg.message;
  
  // Common wrappers in modern WhatsApp
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
  if (m.viewOnceMessage) m = m.viewOnceMessage.message;
  if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
  
  // You can add more wrappers if needed later
  return m;
};

// Cached group metadata getter with rate limit handling (for non-admin checks)
const getCachedGroupMetadata = async (sock, groupId) => {
  try {
    // Validate group JID before attempting to fetch
    if (!groupId || !groupId.endsWith('@g.us')) {
      return null;
    }
    
    // Check cache first
    const cached = groupMetadataCache.get(groupId);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return cached.data; // Return cached data (even if null for forbidden groups)
    }
    
    // Fetch from API
    const metadata = await sock.groupMetadata(groupId);
    
    // Cache it
    groupMetadataCache.set(groupId, {
      data: metadata,
      timestamp: Date.now()
    });
    
    return metadata;
  } catch (error) {
    // Handle forbidden (403) errors - cache null to prevent retry storms
    if (error.message && (
      error.message.includes('forbidden') || 
      error.message.includes('403') ||
      error.statusCode === 403 ||
      error.output?.statusCode === 403 ||
      error.data === 403
    )) {
      // Cache null for forbidden groups to prevent repeated attempts
      groupMetadataCache.set(groupId, {
        data: null,
        timestamp: Date.now()
      });
      return null; // Silently return null for forbidden groups
    }
    
    // Handle rate limit errors
    if (error.message && error.message.includes('rate-overlimit')) {
      const cached = groupMetadataCache.get(groupId);
      if (cached) {
        return cached.data;
      }
      return null;
    }
    
    // For other errors, try cached data as fallback
    const cached = groupMetadataCache.get(groupId);
    if (cached) {
      return cached.data;
    }
    
    // Return null instead of throwing to prevent crashes
    return null;
  }
};

// Live group metadata getter (always fresh, no cache) - for admin checks
const getLiveGroupMetadata = async (sock, groupId) => {
  try {
    // Always fetch fresh metadata, bypass cache
    const metadata = await sock.groupMetadata(groupId);
    
    // Update cache for other features (antilink, welcome, etc.)
    groupMetadataCache.set(groupId, {
      data: metadata,
      timestamp: Date.now()
    });
    
    return metadata;
  } catch (error) {
    // On error, try cached data as fallback
    const cached = groupMetadataCache.get(groupId);
    if (cached) {
      return cached.data;
    }
    return null;
  }
};

// Alias for backward compatibility (non-admin features use cached)
const getGroupMetadata = getCachedGroupMetadata;

// Resolve a JID to a human-readable name from group metadata
const resolveName = (groupMetadata, jid) => {
  if (!groupMetadata || !groupMetadata.participants || !jid) return null;
  const num = jid.split(':')[0].split('@')[0].replace(/\D/g, '');
  for (const p of groupMetadata.participants) {
    const pNum = p.id.split(':')[0].split('@')[0].replace(/\D/g, '');
    if (pNum === num) return p.name || null;
  }
  return null;
};

// Helper functions
const isOwner = (sender) => {
  if (!sender) return false;
  
  // Extract raw number from sender (handle LID, PN, etc)
  let senderNumber = sender.split('@')[0];
  if (senderNumber.includes(':')) {
    senderNumber = senderNumber.split(':')[0];
  }
  
  // Also try normalized version
  const normalizedSender = normalizeJidWithLid(sender);
  const normalizedSenderNumber = normalizeJid(normalizedSender);
  
  // Canonicalize both sides (0833882383 → 27833823833) like buttonHelper.isOwnerJid —
  // config.ownerNumber is stored in local SA format while jids are international,
  // so raw digit equality never matched and every ownerOnly gate was denying the owner.
  const canon = (n) => (database.canonicalNumber ? database.canonicalNumber(n) : String(n || '').replace(/\D/g, ''));
  const isOwnerResult = config.ownerNumber.some(owner => {
    const ownerNum = owner.replace(/\D/g, ''); // Remove any non-digits
    const senderNum = senderNumber.replace(/\D/g, '');
    const normalizedSenderNum = normalizedSenderNumber ? normalizedSenderNumber.replace(/\D/g, '') : '';
    const ownerCanon = canon(owner);
    const senderCanon = canon(senderNum);
    const normalizedSenderCanon = canon(normalizedSenderNum);

    // Check direct match, normalized match, raw number match, or canonical match
    return owner === senderNumber ||
           owner === normalizedSenderNumber ||
           ownerNum === senderNum ||
           ownerNum === normalizedSenderNum ||
           (ownerCanon && (ownerCanon === senderCanon || ownerCanon === normalizedSenderCanon));
  });
  
  if (isOwnerResult) {
    console.log(`Owner verified: ${senderNumber} matched`);
  }
  
  return isOwnerResult;
};

const isMod = (sender) => {
  const number = sender.split('@')[0];
  return database.isModerator(number);
};

// LID mapping cache
const lidMappingCache = new Map();

// Per-message admin cache — cleared at start of each message to avoid 8x network calls
let _adminCacheKey = null;
const _adminCache = new Map(); // `${participant}:${groupId}` → boolean
const _botAdminCache = new Map(); // `${groupId}` → boolean

function clearAdminCache() {
  _adminCache.clear();
  _botAdminCache.clear();
  _adminCacheKey = null;
}

// Track bot-initiated demotes to skip protection handler
const _botDemoted = new Set();

// Track bot-initiated kicks to skip protection handler
const _botKicked = new Set();

// Temporarily-allowed DMs — users unblocked via a Make Order / Apply button
// (or .apply <number> owner invite). While in this window they pass ONLY
// button taps and apply commands; plain-text DMs get warned, then blocked
// on a repeat. TTL 2h. Persisted so a bot restart mid-application doesn't
// drop the window and feed the applicant straight into the blocker.
const _tempAllowed = new Map(); // jid → ts
const TEMP_ALLOW_TTL = 2 * 60 * 60 * 1000;
const TEMP_ALLOWED_DB = path.join(__dirname, 'database', 'tempAllowed.json');

try {
  const saved = JSON.parse(fs.readFileSync(TEMP_ALLOWED_DB, 'utf8'));
  for (const [jid, v] of Object.entries(saved || {})) {
    const ts = typeof v === 'number' ? v : v?.ts;
    if (ts && Date.now() - ts <= TEMP_ALLOW_TTL) _tempAllowed.set(jid, ts);
  }
} catch (e) { /* no file yet / corrupt — start clean */ }

const saveTempAllowed = () => {
  try {
    const out = {};
    for (const [jid, ts] of _tempAllowed) out[jid] = { ts };
    fs.writeFileSync(TEMP_ALLOWED_DB, JSON.stringify(out, null, 2));
  } catch (e) { /* best-effort */ }
};

// Plain-text strikes inside the temp window — keyed by bare digits so the
// phone jid stored by allowTempDm and the (possibly LID) incoming jid match
const _tempStrikes = new Map(); // digits → count

const digitsOf = (jid) => String(jid || '').split(':')[0].split('@')[0].replace(/\D/g, '');

setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [jid, ts] of _tempAllowed) {
    if (now - ts > TEMP_ALLOW_TTL) {
      _tempAllowed.delete(jid);
      _tempStrikes.delete(digitsOf(jid));
      changed = true;
    }
  }
  if (changed) saveTempAllowed();
}, 60 * 60 * 1000).unref();

// Mark a user as temporarily allowed (called from start.js button handlers)
const allowTempDm = (jid) => {
  if (!jid) return;
  _tempAllowed.set(String(jid), Date.now());
  _tempStrikes.delete(digitsOf(jid)); // fresh window, fresh chances
  saveTempAllowed();
};

// Check if a jid is temp-allowed (jid or any variant)
const isTempAllowed = (jid) => {
  if (!jid) return false;
  const j = String(jid);
  if (_tempAllowed.has(j)) return true;
  const num = j.split(':')[0].split('@')[0].replace(/\D/g, '');
  if (!num) return false;
  for (const t of _tempAllowed) {
    const tNum = String(t).split(':')[0].split('@')[0].replace(/\D/g, '');
    if (tNum && tNum === num) return true;
  }
  return false;
};

// Helper to normalize JID to just the number part
const normalizeJid = (jid) => {
  if (!jid) return null;
  if (typeof jid !== 'string') return null;
  
  // Remove device ID if present (e.g., "1234567890:0@s.whatsapp.net" -> "1234567890")
  if (jid.includes(':')) {
    return jid.split(':')[0];
  }
  // Remove domain if present (e.g., "1234567890@s.whatsapp.net" -> "1234567890")
  if (jid.includes('@')) {
    return jid.split('@')[0];
  }
  return jid;
};

// Get LID mapping value from session files
const getLidMappingValue = (user, direction) => {
  if (!user) return null;
  
  const cacheKey = `${direction}:${user}`;
  if (lidMappingCache.has(cacheKey)) {
    return lidMappingCache.get(cacheKey);
  }
  
  const sessionPath = path.join(__dirname, config.sessionName || 'session');
  const suffix = direction === 'pnToLid' ? '.json' : '_reverse.json';
  const filePath = path.join(sessionPath, `lid-mapping-${user}${suffix}`);
  
  if (!fs.existsSync(filePath)) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
  
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const value = raw ? JSON.parse(raw) : null;
    lidMappingCache.set(cacheKey, value || null);
    return value || null;
  } catch (error) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
};

// Normalize JID handling LID conversion
const normalizeJidWithLid = (jid) => {
  if (!jid) return jid;
  
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return `${jid.split(':')[0].split('@')[0]}@s.whatsapp.net`;
    }
    
    let user = decoded.user;
    let server = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    
    const mapToPn = () => {
      const pnUser = getLidMappingValue(user, 'lidToPn');
      if (pnUser) {
        user = pnUser;
        server = server === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        return true;
      }
      return false;
    };
    
    if (server === 'lid' || server === 'hosted.lid') {
      mapToPn();
    } else if (server === 's.whatsapp.net' || server === 'hosted') {
      mapToPn();
    }
    
    if (server === 'hosted') {
      return jidEncode(user, 'hosted');
    }
    return jidEncode(user, 's.whatsapp.net');
  } catch (error) {
    return jid;
  }
};

// Build comparable JID variants (PN + LID) for matching
const buildComparableIds = (jid) => {
  if (!jid) return [];
  
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return [normalizeJidWithLid(jid)].filter(Boolean);
    }
    
    const variants = new Set();
    const normalizedServer = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    
    variants.add(jidEncode(decoded.user, normalizedServer));
    
    const isPnServer = normalizedServer === 's.whatsapp.net' || normalizedServer === 'hosted';
    const isLidServer = normalizedServer === 'lid' || normalizedServer === 'hosted.lid';
    
    if (isPnServer) {
      const lidUser = getLidMappingValue(decoded.user, 'pnToLid');
      if (lidUser) {
        const lidServer = normalizedServer === 'hosted' ? 'hosted.lid' : 'lid';
        variants.add(jidEncode(lidUser, lidServer));
      }
    } else if (isLidServer) {
      const pnUser = getLidMappingValue(decoded.user, 'lidToPn');
      if (pnUser) {
        const pnServer = normalizedServer === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        variants.add(jidEncode(pnUser, pnServer));
      }
    }
    
    return Array.from(variants);
  } catch (error) {
    return [jid];
  }
};

// Find participant by either PN JID or LID JID
const findParticipant = (participants = [], userIds) => {
  const targets = (Array.isArray(userIds) ? userIds : [userIds])
    .filter(Boolean)
    .flatMap(id => buildComparableIds(id));
  
  if (!targets.length) return null;
  
  return participants.find(participant => {
    if (!participant) return false;
    
    const participantIds = [
      participant.id,
      participant.lid,
      participant.userJid
    ]
      .filter(Boolean)
      .flatMap(id => buildComparableIds(id));
    
    return participantIds.some(id => targets.includes(id));
  }) || null;
};

const isAdmin = async (sock, participant, groupId, groupMetadata = null) => {
  if (!participant) return false;
  
  // Early return for non-group JIDs (DMs) - prevents slow sock.groupMetadata() call
  if (!groupId || !groupId.endsWith('@g.us')) {
    return false;
  }
  
  // Check per-message cache
  const cacheKey = `${participant}:${groupId}`;
  if (_adminCache.has(cacheKey)) return _adminCache.get(cacheKey);
  
  // Always fetch live metadata for admin checks
  let liveMetadata = groupMetadata;
  if (!liveMetadata || !liveMetadata.participants) {
    if (groupId) {
      liveMetadata = await getLiveGroupMetadata(sock, groupId);
    } else {
      return false;
    }
  }
  
  if (!liveMetadata || !liveMetadata.participants) {
    _adminCache.set(cacheKey, false);
    return false;
  }
  
  // Use findParticipant to handle LID matching
  const foundParticipant = findParticipant(liveMetadata.participants, participant);
  if (!foundParticipant) {
    _adminCache.set(cacheKey, false);
    return false;
  }
  
  const result = foundParticipant.admin === 'admin' || foundParticipant.admin === 'superadmin';
  _adminCache.set(cacheKey, result);
  return result;
};

const isBotAdmin = async (sock, groupId, groupMetadata = null) => {
  if (!sock.user || !groupId) return false;
  
  // Early return for non-group JIDs (DMs) - prevents slow sock.groupMetadata() call
  if (!groupId.endsWith('@g.us')) {
    return false;
  }
  
  // Check per-message cache
  if (_botAdminCache.has(groupId)) return _botAdminCache.get(groupId);
  
  try {
    // Get bot's JID - Baileys stores it in sock.user.id
    const botId = sock.user.id;
    const botLid = sock.user.lid;
    
    if (!botId) { _botAdminCache.set(groupId, false); return false; }
    
    // Prepare bot JIDs to check - findParticipant will normalize them via buildComparableIds
    const botJids = [botId];
    if (botLid) {
      botJids.push(botLid);
    }
    
    // ALWAYS fetch live metadata for bot admin checks (never use cached)
    const liveMetadata = await getLiveGroupMetadata(sock, groupId);
    
    if (!liveMetadata || !liveMetadata.participants) { _botAdminCache.set(groupId, false); return false; }
    
    const participant = findParticipant(liveMetadata.participants, botJids);
    if (!participant) { _botAdminCache.set(groupId, false); return false; }
    
    const result = participant.admin === 'admin' || participant.admin === 'superadmin';
    _botAdminCache.set(groupId, result);
    return result;
  } catch (error) {
    _botAdminCache.set(groupId, false);
    return false;
  }
};

const isUrl = (text) => {
  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  return urlRegex.test(text);
};

// Format raw number to +country code format (e.g. +27 83 388 2383)
// Normalize text for bad-word matching: lowercase, leetspeak → letters,
// collapse repeated chars (fuckkk → fuck), strip separators (f u c k → fuck).
const normalizeBadword = (text) => {
  if (!text) return '';
  let t = text.toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/2/g, 'z')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/6/g, 'g')
    .replace(/7/g, 't')
    .replace(/8/g, 'b')
    .replace(/9/g, 'g')
    .replace(/@/g, 'a')
    .replace(/\$/g, 's')
    .replace(/!/g, 'i')
    .replace(/[\s.\-_*,|\\/]+/g, '');
  // Collapse runs of the same char so fffuuuck → fuck
  t = t.replace(/(.)\1+/g, '$1');
  return t;
};

// Pre-normalized badword cache: word → normalized form (computed once, not per message)
const _normBadwordCache = new Map();
function getNormalizedBadword(word) {
  const wl = word.toLowerCase().trim();
  if (!wl) return null;
  if (_normBadwordCache.has(wl)) return _normBadwordCache.get(wl);
  const norm = normalizeBadword(wl).replace(/\*/g, '');
  _normBadwordCache.set(wl, norm);
  return norm;
}
// Pre-normalize config defaultBadwords at load time
if (config.defaultBadwords) {
  for (const w of config.defaultBadwords) getNormalizedBadword(w);
}

const formatPhone = (raw) => {
  if (!raw) return '';
  // Reject @lid JIDs — not real phone numbers
  if (raw.includes('@lid')) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length <= 4) return '+' + digits;
  let ccLen = 1;
  if (digits.length >= 11) ccLen = 2;
  if (digits.length >= 12) ccLen = 3;
  const cc = digits.slice(0, ccLen);
  const local = digits.slice(ccLen);
  return `+${cc} ${local}`;
};

// Resolve display name: WhatsApp username > contact name > formatted phone
const resolveDisplayName = (participantJid, participantNumber, participantInfo, sock) => {
  // 1. Try contact store name
  if (sock.store?.contacts?.[participantJid]) {
    const c = sock.store.contacts[participantJid];
    const name = c.notify || c.name;
    if (name && name.trim() && !name.match(/^\d+$/)) return name.trim();
  }
  // 2. Try participantInfo notify/name
  if (participantInfo) {
    if (participantInfo.notify?.trim() && !participantInfo.notify.match(/^\d+$/)) return participantInfo.notify.trim();
    if (participantInfo.name?.trim() && !participantInfo.name.match(/^\d+$/)) return participantInfo.name.trim();
  }
  // 3. If @lid JID, try resolving via getBusinessInfo or contacts
  if (participantJid?.includes('@lid')) {
    // Try all contacts for a match
    if (sock.store?.contacts) {
      for (const [jid, c] of Object.entries(sock.store.contacts)) {
        if (c.lid === participantJid || c.lid === participantNumber) {
          const name = c.notify || c.name;
          if (name && name.trim() && !name.match(/^\d+$/)) return name.trim();
        }
      }
    }
    return 'A member'; // Can't resolve @lid to a name
  }
  // 4. Fall back to formatted phone number
  return formatPhone(participantNumber);
};

const hasGroupLink = (text) => {
  const linkRegex = /chat.whatsapp.com\/([0-9A-Za-z]{20,24})/i;
  return linkRegex.test(text);
};

// System JID filter - checks if JID is from broadcast/status/newsletter
const isSystemJid = (jid) => {
  if (!jid) return true;
  return jid.includes('@broadcast') || 
         jid.includes('status.broadcast') || 
         jid.includes('@newsletter') ||
         jid.includes('@newsletter.');
};

// Main message handler
const handleMessage = async (sock, msg) => {
  try {
    const from = msg.key.remoteJid;

    // Clear per-message admin cache (avoids 8x redundant network calls)
    clearAdminCache();

    // System message filter FIRST — even button-shaped messages from
    // broadcast/status/newsletter jids must never reach button handlers
    // (the open evrsvp:/again: prefixes would otherwise try to reply to
    // a broadcast jid)
    if (isSystemJid(from)) {
      return; // Silently ignore system messages
    }

    if (!msg.message) {
      // Button taps might not have msg.message — check anyway
          if (await handleButtonResponse(sock, msg, async (sender, from) => (await isAdmin(sock, sender, from)) || isOwner(sender) || msg.key.fromMe)) return;
      return;
    }

        // Interactive button responses — route to registered button handlers
        // BEFORE the DM blocker / prefix gate so button presses always work.
        try {
          if (await handleButtonResponse(sock, msg, async (sender, from) => (await isAdmin(sock, sender, from)) || isOwner(sender) || msg.key.fromMe)) return;
        } catch (btnErr) {
          if (!btnErr.message?.includes('Cannot find module')) {
            console.error('[BUTTON] route error:', btnErr.message);
          }
        }

        // 📸 Set team image — owner replies to an image after !setteamimage
        try {
          const imageMsg = msg.message?.imageMessage || msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage;
          if (imageMsg) {
            const senderJid = msg.key.participant || msg.key.remoteJid;
            const setTeamImg = require('./commands/admin/setteamimage');
            if (await setTeamImg.handleImage(sock, msg, from, senderJid)) return;
          }
        } catch (e) {}

        // 🔒 DM BLOCKER (EARLY - fires on ANY message, command or not, before prefix gate)
        // When selfMode is ON, block DMs from anyone who isn't owner or approved.
        // Team admins: blocked if no pending applications for their teams.
        // Applicants: allowed if they have a pending application.
        if (!from.endsWith('@g.us')) {
          try {
            const dmGlobal = database.getGlobalSettings();
            const dmSenderRaw = msg.key.fromMe ? (sock.user.id.split(':')[0] + '@s.whatsapp.net') : (msg.key.participant || msg.key.remoteJid);
            // LID → phone: unblock + temp-allow land on the phone jid, so an
            // incoming LID-jid DM must be read as the same person — otherwise
            // the blocker treats the applicant as a stranger and re-blocks
            // them mid-application
            const dmSender = normalizeJidWithLid(dmSenderRaw) || dmSenderRaw;
            if (dmGlobal.selfMode && !msg.key.fromMe && !isOwner(dmSender) && !database.isApprovedNumber(dmSender)) {
              const dmText =
                (msg.message?.conversation) ||
                (msg.message?.extendedTextMessage?.text) ||
                (msg.message?.imageMessage?.caption) ||
                (msg.message?.videoMessage?.caption) ||
                '';
              const dmBody = (dmText || '').trim().toLowerCase();
              const prefixEsc = (config.prefix || '.').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              // Both apply entry points pass — they're what the window is FOR
              const isApplyCmd = new RegExp('^' + prefixEsc + 'crew\\s+apply\\b').test(dmBody) ||
                                 new RegExp('^' + prefixEsc + 'apply\\s+\\S').test(dmBody);

              // Team admin check — allowed only if they have pending applications for their teams
              if (database.isTeamAdmin(dmSender)) {
                if (database.hasPendingApplicationsForAnyTeam(dmSender)) {
                  // Team admin with pending apps — let through (accept/deny restriction at command level)
                } else {
                  // Team admin with NO pending apps — refuse, but NEVER block:
                  // their line opens the moment an application lands, and
                  // blocking one kills accept/deny outright.
                  try {
                    await sock.sendMessage(from, {
                      text: `🚫 *NO PENDING APPLICATIONS*\n\n` +
                            `You can't text this bot right now — nothing's waiting on your teams\n` +
                            `Your line is only open to *accept/deny applications*\n` +
                            `Text me the moment somebody applies and I'll let you in`
                    }, { quoted: msg });
                  } catch (warnErr) {
                    console.error('[DMBLOCKER] admin refusal send failed:', warnErr.message);
                  }
                  verdictReact(sock, from, msg, '🚫');
                  return;
                }
              }
              // Applicant check — allowed if they have a pending application
              else if (database.hasPendingApplication(dmSender) || isApplyCmd) {
                // Applicant with pending app or starting application — let through
                // Send progressive response for non-command, non-button messages
                const isBtnTap = !!(msg.message?.templateButtonReplyMessage ||
                  msg.message?.buttonsResponseMessage || msg.message?.interactiveResponseMessage);
                if (!isApplyCmd && !isBtnTap) {
                  const state = getApplicantState(dmSender);
                  if (state.state === 'wizard') {
                    await sock.sendMessage(from, {
                      text: `🔘 Question ${state.currentQ} of your ${state.teamKey} form — hit the answer buttons above ☝️`
                    }, { quoted: msg });
                    return;
                  }
                  if (state.state === 'review') {
                    await sock.sendMessage(from, {
                      text: `✅ Checking your answers — either Confirm & Send or Change Answer above ☝️`
                    }, { quoted: msg });
                    return;
                  }
                }
              }
              // Active crew wizard session — allow through (user typing answers)
              else if (hasActiveSession(dmSender)) {
                // User is in the middle of the crew application wizard
                const state = getApplicantState(dmSender);
                if (state.state === 'wizard') {
                  await sock.sendMessage(from, {
                    text: `🔘 Question ${state.currentQ} of your ${state.teamKey} form — hit the answer buttons above ☝️`
                  }, { quoted: msg });
                  return;
                }
                if (state.state === 'review') {
                  await sock.sendMessage(from, {
                    text: `✅ Checking your answers — either Confirm & Send or Change Answer above ☝️`
                  }, { quoted: msg });
                  return;
                }
              }
              // Join-gate grace (kicked from a security group, 48h apply
              // window) — button taps and apply commands pass; ANY text
              // gets the two-button menu (apply / make order), never a
              // block until the 48h clock runs out (sweep handles that)
              else if (joinGate.isGraceActive(dmSender)) {
                const isButtonTap = !!(msg.message?.templateButtonReplyMessage || msg.message?.buttonsResponseMessage || msg.message?.interactiveResponseMessage);
                if (!isButtonTap && !isApplyCmd) {
                  if (joinGate.shouldSendMenu(dmSender)) {
                    const menu = joinGate.graceMenuText();
                    try {
                      await sock.sendMessage(from, {
                        text: menu.text,
                        buttons: menu.buttons,
                        footer: menu.footer,
                      }, { quoted: msg });
                    } catch (menuErr) {
                      console.error('[JOIN-GATE] menu reply failed:', menuErr.message);
                    }
                  }
                  return;
                }
                // button tap / apply command — let through
              }
              // Temp-allowed (unblocked via Make Order / Apply button) —
              // button taps and apply commands pass; plain-text DMs get ONE
              // nudge (they may be texting "kssmp" instead of tapping a
              // button), second strike blocks
              else if (isTempAllowed(dmSender) || isTempAllowed(from)) {
                const isButtonTap = !!(msg.message?.templateButtonReplyMessage || msg.message?.buttonsResponseMessage || msg.message?.interactiveResponseMessage);
                if (!isButtonTap && !isApplyCmd) {
                  const strikeKey = digitsOf(dmSender) || digitsOf(from);
                  const strikes = (_tempStrikes.get(strikeKey) || 0) + 1;
                  _tempStrikes.set(strikeKey, strikes);

                  if (strikes === 1) {
                    // First text — steer them to the buttons, don't nuke the flow
                    const p = config.prefix || '.';
                    try {
                      await sock.sendMessage(from, {
                        text: `🤖 *BUTTONS ONLY* — I'm a bot, hey\n\n` +
                              `Pick a team by tapping one of the buttons above ☝️\n` +
                              `or send \`${p}crew apply <team>\` to apply by text\n\n` +
                              `⚠️ Text me anything else and your number is BLOCKED ⛔🔒`
                      }, { quoted: msg });
                    } catch (warnErr) {
                      console.error('[DMBLOCKER] temp nudge failed:', warnErr.message);
                    }
                    return;
                  }

                  // Strike 2+ — they were warned, block them
                  for (const t of [..._tempAllowed.keys()]) {
                    if (digitsOf(t) === strikeKey) _tempAllowed.delete(t);
                  }
                  _tempStrikes.delete(strikeKey);
                  saveTempAllowed();
                  try {
                    await sock.sendMessage(from, {
                      text: `🔓 *TIME'S UP* — you're blocked again\n\n` +
                            `Your number was only allowed to make orders or apply for security\n` +
                            `I warned you, and you texted again ${voice.tag('neutral')}\n\n` +
                            `⚠️ *Your number is now BLOCKED* ⛔🔒`
                    }, { quoted: msg });
                  } catch (warnErr) {
                    console.error('[DMBLOCKER] temp block warning failed:', warnErr.message);
                  }
                  try {
                    await updateBlockStatusSafe(sock, dmSender, 'block');
                  } catch (blockErr) {
                    console.error('[DMBLOCKER] temp block failed:', blockErr.message);
                  }
                  verdictReact(sock, from, msg, '🚫');
                  return;
                }
                // Button tap or apply command — let through
              }
              // Regular user — block
              else {
                try {
                  await sock.sendMessage(from, {
                    text: `🚫 *DON'T TEXT THIS NUMBER* — it's a *bot*, nobody's here 🤖\n` +
                          `📲 *Message me on:* ${config.contactNumber}\n` +
                          `⚠️ *One more message and your number is BLOCKED* ⛔🔒`
                  }, { quoted: msg });
                  } catch (warnErr) {
                    console.error('[DMBLOCKER] warning send failed:', warnErr.message);
                  }
                try {
                  await updateBlockStatusSafe(sock, dmSender, 'block');
                } catch (blockErr) {
                  console.error('[DMBLOCKER] block failed:', blockErr.message);
                }
                verdictReact(sock, from, msg, '🚫');
                return;
              }
            }
          } catch (dmErr) {
            console.error('[DMBLOCKER] early check error:', dmErr.message);
          }
        }

        // Progressive responses for non-command DMs from applicants
        // Catches messages that pass the DM blocker but aren't commands
        if (!from.endsWith('@g.us') && !msg.key.fromMe) {
          try {
            const dmText2 =
              (msg.message?.conversation) ||
              (msg.message?.extendedTextMessage?.text) || '';
            const dmBody2 = (dmText2 || '').trim();
            if (dmBody2 && !dmBody2.startsWith(config.prefix)) {
              const progSender = msg.key.participant || from;
              const state = getApplicantState(progSender);
              if (state.state === 'pending_submitted' || state.state === 'pending_incomplete' || state.state === 'pending_approved') {
                await sendProgressiveResponse(sock, from, state, msg);
                return;
              }
            }
          } catch (progErr) {
            console.error('[PROGRESSIVE] response error:', progErr.message);
          }
        }
    
        // Auto-React System
    try {
      // Runtime config comes from utils/autoReact persistence (the old code
      // read config.autoReact, which .autoreact never updated — feature was
      // dead: broken persistence AND a gate that always saw false).
      let autoReactCfg = { enabled: !!config.autoReact, mode: config.autoReactMode || 'bot' };
      try { autoReactCfg = require('./utils/autoReact').load(); } catch (e) { /* fallback to config */ }
      if (autoReactCfg.enabled && msg.message && !msg.key.fromMe) {
        const content = msg.message.ephemeralMessage?.message || msg.message;
        const text =
          content.conversation ||
          content.extendedTextMessage?.text ||
          '';

        const jid = msg.key.remoteJid;
        const emojis = ['❤️','🔥','👌','💀','😁','✨','👍','🤨','😎','😂','🤝','💫'];
        
        const mode = autoReactCfg.mode || 'bot';

        if (mode === 'bot') {
          const prefixList = [config.prefix || '.'];
          const trimmed = (text || '').trim();
          if (prefixList.includes(trimmed[0])) {
            // Progressive reactions already stage known commands — don't
            // double-react with a generic ⏳ on top of them.
            const candidate = trimmed.slice(1).trim().split(/\s+/)[0]?.toLowerCase();
            const staged = config.progressReactions && candidate && commands.has(candidate);
            if (!staged) {
              sock.sendMessage(jid, {
                react: { text: '⏳', key: msg.key }
              }).catch(() => {});
            }
          }
        }

        if (mode === 'all') {
          const rand = emojis[Math.floor(Math.random() * emojis.length)];
          sock.sendMessage(jid, {
            react: { text: rand, key: msg.key }
          }).catch(() => {});
        }
      }
    } catch (e) {
      console.error('[AutoReact Error]', e.message);
    }
    
    // Unwrap containers first
    const content = getMessageContent(msg);
    // Note: We don't return early if content is null because forwarded status messages might not have content
    
    // Still check for actual message content for regular processing
    let actualMessageTypes = [];
    if (content) {
      const allKeys = Object.keys(content);
      // Filter out protocol/system messages and find actual message content
      const protocolMessages = ['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'];
      actualMessageTypes = allKeys.filter(key => !protocolMessages.includes(key));
    }
    
    // We'll check for empty content later after we've processed group messages
    
    // Use the first actual message type (conversation, extendedTextMessage, etc.)
    const messageType = actualMessageTypes[0];
    
    // from already defined above in DM block check
    const sender = msg.key.fromMe ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : msg.key.participant || msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us'); // Should always be true now due to DM block above

    // Learn the sender's display name so commands can show "Tapiwa"
    // instead of a raw jid/lid (see utils/nameCache.js)
    if (msg.pushName && sender) nameCache.remember(sender, msg.pushName);
    
    // Fetch group metadata immediately if it's a group
    const groupMetadata = isGroup ? await getGroupMetadata(sock, from) : null;
    
    // Anti-group mention protection (check BEFORE prefix check, as these are non-command messages)
    if (isGroup) {
      // Debug logging to confirm we're trying to call the handler
      const groupSettings = database.getGroupSettings(from);
      // Debug log removed
      if (groupSettings.antigroupmention) {
        // Debug log removed
      }
      try {
        await handleAntigroupmention(sock, msg, groupMetadata);
      } catch (error) {
        console.error('Error in antigroupmention handler:', error);
      }
    }
    
    // Track group message statistics (exclude bot's own messages)
    if (isGroup && !msg.key.fromMe) {
      addMessage(from, sender);
    }
    
    // Return early for non-group messages with no recognizable content
    if (!content || actualMessageTypes.length === 0) return;
    
    // 🔹 Button response should also check unwrapped content
    const btn = content.buttonsResponseMessage || msg.message?.buttonsResponseMessage;
    if (btn) {
      const buttonId = btn.selectedButtonId;
      const displayText = btn.selectedDisplayText;
      
      // Handle button clicks by routing to commands
      if (buttonId === 'btn_menu') {
        // Execute menu command
        const menuCmd = commands.get('menu');
        if (menuCmd) {
          await menuCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender) || msg.key.fromMe,
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            sock,
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } }),
            fail: () => {}
          });
        }
        return;
      } else if (buttonId === 'btn_ping') {
        // Execute ping command
        const pingCmd = commands.get('ping');
        if (pingCmd) {
          await pingCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender) || msg.key.fromMe,
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            sock,
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } }),
            fail: () => {}
          });
        }
        return;
      } else if (buttonId === 'btn_help') {
        // Execute list command again (help)
        const listCmd = commands.get('list');
        if (listCmd) {
          await listCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender) || msg.key.fromMe,
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            sock,
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } }),
            fail: () => {}
          });
        }
        return;
      }
    }
    
    // Get message body from unwrapped content
    let body = '';
    if (content.conversation) {
      body = content.conversation;
    } else if (content.extendedTextMessage) {
      body = content.extendedTextMessage.text || '';
    } else if (content.imageMessage) {
      body = content.imageMessage.caption || '';
    } else if (content.videoMessage) {
      body = content.videoMessage.caption || '';
    } else if (content.listResponseMessage) {
      // Handle list menu responses - the rowId is the command to execute
      const listResponse = content.listResponseMessage;
      body = listResponse.singleSelectReply?.selectedRowId || '';
      console.log('[LIST] Response:', body);
    }
    
    body = (body || '').trim();
    
    // Check antiall protection (owner only feature)
    if (isGroup) {
      const groupSettings = database.getGroupSettings(from);
      if (groupSettings.antiall) {
        const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
        const senderIsOwner = isOwner(sender);
        
        if (!senderIsAdmin && !senderIsOwner) {
          const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
          if (botIsAdmin) {
            await sock.sendMessage(from, { delete: msg.key });
            return;
          }
        }
      }
      
      // Anti-tag protection (check BEFORE text check, as tagall can have no text)
      if (groupSettings.antitag && !msg.key.fromMe) {
        const ctx = content.extendedTextMessage?.contextInfo;
        const mentionedJids = ctx?.mentionedJid || [];
        
        const messageText = (
          body ||
          content.imageMessage?.caption ||
          content.videoMessage?.caption ||
          ''
        );
        
        const textMentions = messageText.match(/@[\d+\s\-()~.]+/g) || [];
        const numericMentions = messageText.match(/@\d{10,}/g) || [];
        
        const uniqueNumericMentions = new Set();
        numericMentions.forEach((mention) => {
          const numMatch = mention.match(/@(\d+)/);
          if (numMatch) uniqueNumericMentions.add(numMatch[1]);
        });
        
        const mentionedJidCount = mentionedJids.length;
        const numericMentionCount = uniqueNumericMentions.size;
        const totalMentions = Math.max(mentionedJidCount, numericMentionCount);
        
        if (totalMentions >= 3) {
          try {
            const participants = groupMetadata.participants || [];
            const mentionThreshold = Math.max(3, Math.ceil(participants.length * 0.5));
            const hasManyNumericMentions = numericMentionCount >= 10 ||
              (numericMentionCount >= 5 && numericMentionCount >= mentionThreshold);
            
            if (totalMentions >= mentionThreshold || hasManyNumericMentions) {
              const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
              const senderIsOwner = isOwner(sender);
              
              if (!senderIsAdmin && !senderIsOwner) {
                const action = (groupSettings.antitagAction || 'delete').toLowerCase();
                
                if (action === 'delete') {
                  try {
                    await sock.sendMessage(from, { delete: msg.key });
                    await sock.sendMessage(from, { 
                      text: `🚫 *KAMI SECURITY*\n\n${bold('TAGALL DETECTED!')}\n\n@${sender.split('@')[0]} triggered anti-tagall.\n\n_Automated action._`,
                      mentions: [sender]
                    }, { quoted: msg });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                } else if (action === 'kick') {
                  try {
                    await sock.sendMessage(from, { delete: msg.key });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                  
                  const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
                  if (botIsAdmin) {
                    // Mark as bot-initiated so protection doesn't re-add (prevents loop)
                    _botKicked.add(sender);
                    setTimeout(() => _botKicked.delete(sender), 5000);
                    const antitagKick = await groupAction(sock, from, [sender], 'remove');
                    if (!antitagKick.ok) console.error('Failed to kick for antitag:', antitagKick.error);
                    const usernames = [`@${sender.split('@')[0]}`];
                    await sock.sendMessage(from, {
                      text: antitagKick.ok
                        ? `🚫 *KAMI SECURITY*\n\n${bold('REMOVED')} @${sender.split('@')[0]}\n\n_Reason: you were tagging everyone in the group_\n\n_That's a warning — push it and you're gone._`
                        : `⚠️ *KAMI SECURITY*\n\nCouldn't remove @${sender.split('@')[0]} (${antitagKick.error || 'not allowed'})\n\n_Reason: you were tagging everyone in the group_\n\n_KAMI, check my admin status — they're still here._`,
                      mentions: [sender],
                    }, { quoted: msg });
                  }
                }
                return;
              }
            }
          } catch (e) {
            console.error('Error during anti-tag enforcement:', e);
          }
        }
      }
    }
    
    // AutoSticker feature - convert images/videos to stickers automatically
    if (isGroup) { // Process all messages in groups (including bot's own messages)
      const groupSettings = database.getGroupSettings(from);
      if (groupSettings.autosticker) {
        const mediaMessage = content?.imageMessage || content?.videoMessage;
        
        // Only process if it's an image or video (not documents)
        if (mediaMessage) {
          // Skip if message has a command prefix (let command handle it)
          if (!body.startsWith(config.prefix)) {
            try {
              // Import sticker command logic
              const stickerCmd = commands.get('sticker');
              if (stickerCmd) {
                // Execute sticker conversion silently
                await stickerCmd.execute(sock, msg, [], {
                  from,
                  sender,
                  isGroup,
                  groupMetadata,
                  isOwner: isOwner(sender) || msg.key.fromMe,
                  isAdmin: await isAdmin(sock, sender, from, groupMetadata),
                  isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
                  isMod: isMod(sender),
                  sock,
                  reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
                  edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
                  react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } }),
            fail: () => {}
                });
                return; // Don't process as command after auto-converting
              }
  } catch (error) {
              console.error('[AutoSticker Error]:', error);
              // Continue to normal processing if autosticker fails
            }
          }
        }
      }
    }

    // CPM event wizard — armed typed-text capture. Sits BEFORE the games
    // so an armed step beats bomb/tictactoe input, and BEFORE the group
    // protections (antibadword/antiflood/slowmode) so the host's draft
    // text can never be deleted or throttled mid-build — those plugins
    // exempt admins, but a host demoted mid-build loses the exemptions.
    try {
      if (await eventWizard.captureText(sock, msg, { from, sender, body, isGroup, pushName: msg.pushName })) return;
    } catch (e) {
      console.error('[EVWIZ] hook error:', e.message);
    }

     // Check for active bomb games (before prefix check) — skip if no active games
    try {
      const bombModule = require('./commands/fun/bomb');
      if (bombModule.gameState && bombModule.gameState.size > 0 && bombModule.gameState.has(sender)) {
        const bombCommand = commands.get('bomb');
        if (bombCommand && bombCommand.execute) {
          // User has active game, process input
          await bombCommand.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender) || msg.key.fromMe,
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            sock,
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } }),
            fail: () => {}
          });
          return; // Don't process as command
        }
      }
    } catch (e) {
      // Silently ignore if bomb command doesn't exist or has errors
    }
    
    // NOTE: the old tictactoe pre-prefix interception block was removed —
    // it required commands/fun/tictactoe (never existed since the game
    // moved to commands/games/), so it threw MODULE_NOT_FOUND and was
    // silently swallowed on EVERY group message. The current game
    // (commands/games/tictactoe.js) plays via !ttt <1-9> commands and
    // needs no interception.

    // AFK check — auto-reply when AFK user sends message or someone mentions AFK user
    if (isGroup && afkModule && !msg.key.fromMe) {
      // Check if sender was AFK — notify return
      const senderAfk = afkModule.checkAfk(sender);
      if (senderAfk) {
        const duration = Date.now() - senderAfk.since;
        const mins = Math.floor(duration / 60000);
        const secs = Math.floor((duration % 60000) / 1000);
        const timeStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
        await sock.sendMessage(from, {
          text: `✅ *WELCOME BACK*\n\n@${sender.split('@')[0]} _is no longer AFK_\n⏱️ _Was AFK for ${timeStr}_`,
          mentions: [sender]
        }, { quoted: msg });
        afkModule.clearAfk(sender);
      }
      // Check if message mentions an AFK user
      if (afkModule.isAfkUser) {
        const mentions = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        for (const mentioned of mentions) {
          const afkData = afkModule.checkAfk(mentioned);
          if (afkData) {
            const mins = Math.floor((Date.now() - afkData.since) / 60000);
            const timeStr = mins > 0 ? `${mins}m` : `${Math.floor((Date.now() - afkData.since) / 1000)}s`;
            await sock.sendMessage(from, {
              text: `⚠️ *AFK*\n\n@${mentioned.split('@')[0]} _is AFK_${afkData.reason ? `\n💬 _${afkData.reason}_` : ''}\n⏱️ _For ${timeStr}_`,
              mentions: [mentioned]
            }, { quoted: msg });
          }
        }
      }
    }

    // Antibadword — handle messages with banned words (warn/delete/kick per setting) — admins/owners exempt
    if (isGroup && !msg.key.fromMe) {
      try {
        const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
        if (!senderIsAdmin && !isOwner(sender)) {
          const groupSettings = database.getGroupSettings(from);
          const badwords = (groupSettings.badwords || []).concat(config.defaultBadwords || []);
          if (groupSettings.antibadword && badwords.length > 0 && body) {
            const normBody = normalizeBadword(body);
            for (const word of badwords) {
              const normWord = getNormalizedBadword(word);
              if (!normWord) continue;
              const hit = normBody.includes(normWord);
              if (hit) {
                const action = groupSettings.badwordAction || 'delete';
                try {
                  if (action !== 'warn') await sock.sendMessage(from, { delete: msg.key });
                } catch (e) {}
                if (action === 'warn' || action === 'delete') {
                  await sock.sendMessage(from, {
                    text: action === 'warn'
                      ? `⚠️ *BAD WORD*\n\n@${sender.split('@')[0]} _that word's not allowed here_`
                      : `🚫 *BAD WORD*\n\n@${sender.split('@')[0]} _message deleted — that word's not allowed here_\n\n_Mxm, watch your mouth shame_`,
                    mentions: [sender]
                  }, { quoted: msg });
                } else if (action === 'kick') {
                  // Mark as bot-initiated so protection doesn't re-add (prevents loop)
                  _botKicked.add(sender);
                  setTimeout(() => _botKicked.delete(sender), 5000);
                  // Honest: kick first, then claim what happened — "_kicked_"
                  // used to fire before the attempt and regardless of outcome
                  const badwordKick = await groupAction(sock, from, [sender], 'remove');
                  await sock.sendMessage(from, {
                    text: badwordKick.ok
                      ? `🚫 *BAD WORD*\n\n@${sender.split('@')[0]} _kicked — bad word detected_`
                      : `🚫 *BAD WORD*\n\n@${sender.split('@')[0]} _dropped a bad word — I couldn't kick them (${badwordKick.error || 'not allowed'})_`,
                    mentions: [sender]
                  }, { quoted: msg });
                }
                return;
              }
            }
          }
        }
      } catch (e) {}
    }

    // Antiflood — auto-warn/kick spammers — admins/owners exempt
    if (isGroup && !msg.key.fromMe) {
      try {
        const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
        if (!senderIsAdmin && !isOwner(sender)) {
        const groupSettings = database.getGroupSettings(from);
        if (groupSettings.antiflood) {
          const limit = groupSettings.antifloodLimit || 5;
          const window = groupSettings.antifloodWindow || 10;
          const action = groupSettings.antifloodAction || 'warn';
          const key = `${from}:${sender}`;
          const now = Date.now();
          const tracker = floodTracker.get(key);

          if (!tracker || (now - tracker.firstMsgTime) > window * 1000) {
            floodTracker.set(key, { count: 1, firstMsgTime: now });
          } else {
            tracker.count++;
              if (tracker.count >= limit) {
              floodTracker.delete(key);
              if (action === 'kick') {
                // Mark as bot-initiated so protection doesn't re-add (prevents loop)
                _botKicked.add(sender);
                setTimeout(() => _botKicked.delete(sender), 5000);
                // Honest: kick FIRST, then claim what actually happened —
                // "_kicked for spamming_" used to fire before the attempt
                const floodKick = await groupAction(sock, from, [sender], 'remove');
                await sock.sendMessage(from, floodKick.ok
                  ? {
                      text: `🚫 *FLOOD DETECTED*\n\n@${sender.split('@')[0]} _kicked for spamming_`,
                      mentions: [sender]
                    }
                  : {
                      text: `🚫 *FLOOD DETECTED*\n\n@${sender.split('@')[0]} _is flooding — I couldn't kick them (${floodKick.error || 'not allowed'})_`,
                      mentions: [sender]
                    }, { quoted: msg });
              } else if (action === 'delete') {
                // Delete the offending messages
                try {
                  await sock.sendMessage(from, { delete: msg.key });
                } catch (e) {}
                await sock.sendMessage(from, {
                  text: `🗑️ *FLOOD CLEANED*\n\n@${sender.split('@')[0]} _stop spamming — your messages got cleaned_`,
                  mentions: [sender]
                }, { quoted: msg });
              } else {
                // warn — warn the spammer directly (DM them + group notice)
                try {
                  const warnCmd = commands.get('warn');
                  if (warnCmd) {
                    await warnCmd.execute(sock, msg, ['Auto-warn: flooding'], {
                      from, sender, groupMetadata,
                      isOwner: isOwner(sender) || msg.key.fromMe,
                      isAdmin: await isAdmin(sock, sender, from, groupMetadata),
                      isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
                      sock,
                      reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
                      edit: (key, text) => sock.sendMessage(from, { text, edit: key }),
                      fail: () => {}
                    });
                  }
                } catch (e) {}
                // Direct DM to the spammer so THEY get the warning personally
                try {
                  // Only DM a resolvable phone jid — LID digits aren't a phone
                  // number, so `${lidDigits}@s.whatsapp.net` could land on a
                  // stranger's account. Skip the DM when unmapped.
                  const resolved = normalizeJidWithLid(sender);
                  if (resolved && resolved.includes('@s.whatsapp.net')) {
                    await sock.sendMessage(resolved, {
                      text: `⚠️ *FLOOD WARNING*\n\nSho — slow down, you\'re spamming this group like there\'s no tomorrow.\n\n_One more burst and I\'m kicking you out_`
                    });
                  }
                } catch (e) {}
              }
              verdictReact(sock, from, msg, '🚫');
              return;
            }
          }
        }
        }
      } catch (e) {}
    }

// Slowmode enforcement (group messages only — admins bypass)
    if (isGroup && slowmodeModule && !msg.key.fromMe) {
      const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
      if (!senderIsAdmin && !isOwner(sender)) {
      const slowSettings = database.getGroupSettings(from);
      const slowSec = slowSettings.slowmode || 0;
      if (slowSec > 0) {
        const trackMap = slowmodeModule.lastMessageTime;
        const userKey = `${from}:${sender}`;
        const lastTime = trackMap.get(userKey) || 0;
        const elapsed = (Date.now() - lastTime) / 1000;

        if (elapsed < slowSec && lastTime > 0) {
          const remaining = Math.ceil(slowSec - elapsed);
          // Throttle the warning itself — previously EVERY message inside the
          // cooldown window fired another group reply (a self-inflicted burst
          // that added rate-limit pressure instead of calming things down).
          const warnKey = `warn:${userKey}`;
          const lastWarn = trackMap.get(warnKey) || 0;
          if (Date.now() - lastWarn > slowSec * 1000) {
            trackMap.set(warnKey, Date.now());
            await sock.sendMessage(from, {
              text: `🐢 *SLOWMODE*\n\n@${sender.split('@')[0]} — wait *${remaining}s* before sending again`,
              mentions: [sender]
            }, { quoted: msg });
            verdictReact(sock, from, msg, '🚫');
          }
          return;
        }

        trackMap.set(userKey, Date.now());

        // Cleanup old entries every 100 messages
        if (trackMap.size > 200) {
          const now = Date.now();
          for (const [key, time] of trackMap) {
            if (now - time > 300000) trackMap.delete(key);
          }
        }
      }
      }
    }
    
    // Check if message starts with prefix
    if (!body.startsWith(config.prefix)) return;
    
    // Parse command
    const args = body.slice(config.prefix.length).trim().split(/\s+/);
    const commandName = args.shift().toLowerCase();
    
    // Get command
    const command = commands.get(commandName);
    if (!command) {
      // Unknown command = failed request — end on ❌ instead of staying silent.
      if (commandName) verdictReact(sock, from, msg, '❌');
      return;
    }
    
    // Check self mode (private mode) - only owner/approved can use commands (DMs ONLY, groups unaffected)
    // Pending applicants, team admins and temp-allowed (apply/order invite) users are
    // exempt so the .crew apply / accept / deny flow works in DMs. Join-gate
    // grace users are exempt too — the early blocker already menu-replies
    // their texts and passes their apply commands.
    const globalSettings = database.getGlobalSettings();
    const senderNorm = normalizeJidWithLid(sender) || sender;
    if (!isGroup && globalSettings.selfMode && !isOwner(senderNorm) && !database.isApprovedNumber(senderNorm) && !database.isTeamAdmin(senderNorm) && !database.hasPendingApplication(senderNorm) && !hasActiveSession(senderNorm) && !isTempAllowed(senderNorm) && !isTempAllowed(sender) && !isTempAllowed(from) && !joinGate.isGraceActive(senderNorm) && !joinGate.isGraceActive(sender)) {
      // Send warning then block (owner can never reach here due to isOwner check above)
      try {
        await sock.sendMessage(from, {
          text: `🚫 *DON'T TEXT THIS NUMBER* — it's a *bot*, nobody's here 🤖\n` +
                `📲 *Message me on:* ${config.contactNumber}\n` +
                `⚠️ *One more message and your number is BLOCKED* ⛔🔒`
        }, { quoted: msg });
        await updateBlockStatusSafe(sock, senderNorm, 'block');
      } catch (e) {
        console.error('[DMBLOCKER] block failed:', e.message);
      }
      verdictReact(sock, from, msg, '🚫');
      return;
    }
    
    // Team admin DM restriction — can ONLY accept/deny/applicants/pending from DMs.
    // Owner keeps universal access. Approved team admins also get full access.
    if (!isGroup && database.isTeamAdmin(sender) && !isOwner(sender) && !database.isApprovedNumber(sender)) {
      const lowerBody = (body || '').trim().toLowerCase();
      const prefixEscaped = config.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prefix = config.prefix || '.';
      const isAllowedCmd = new RegExp('^' + prefixEscaped +
        'crew\\s+(accept|deny|hire|reject|fire|applicants|pending)\\b').test(lowerBody);
      if (!isAllowedCmd) {
        verdictReact(sock, from, msg, '🚫');
        return sock.sendMessage(from, {
          text: `❌ *ERROR*\n\n` +
                `Ai — as a team admin you only accept or deny pending applications in DMs\n\n` +
                `✅ Accept: \`${prefix}crew accept <App ID>\`\n` +
                `❌ Deny: \`${prefix}crew deny <App ID> <reason>\`\n` +
                `📋 View pending: \`${prefix}crew applicants <team>\`\n\n` +
                `_You need KAMI's say-so before you can use the other commands_`,
        }, { quoted: msg });
      }
    }
    
    // Applicant DM restriction — can ONLY use crew application commands while pending.
    // Owner keeps universal access. Team admins handled above.
    if (!isGroup && !database.isTeamAdmin(sender) && !isOwner(sender) && database.hasPendingApplication(sender)) {
      const lowerBody = (body || '').trim().toLowerCase();
      const prefixEscaped = config.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prefix = config.prefix || '.';
      const isAllowedCmd = new RegExp('^' + prefixEscaped +
        'crew\\s+(apply|withdraw|applicants|pending)(?=\\s|$)').test(lowerBody);
      if (!isAllowedCmd) {
        const state = getApplicantState(sender);
        let restrictionMsg;
        switch (state.state) {
          case 'pending_submitted':
            restrictionMsg =
              `⏳ *APPLICATION PENDING*\n\n` +
              `Your *${state.teamKey}* form is sitting with an admin right now.\n` +
              `Chill — an admin will accept or deny you shortly.\n\n` +
              `❌ No other commands until this application is sorted, shame.\n\n` +
              `💡 *Crew commands you can use:*\n` +
              `\`${prefix}crew apply <team>\` — apply to another team\n` +
              `\`${prefix}crew withdraw ${state.appUid}\` — withdraw your application\n` +
              `\`${prefix}crew applicants ${state.teamKey}\` — check your app status`;
            break;
          case 'pending_incomplete':
            restrictionMsg =
              `📋 *APPLICATION INCOMPLETE*\n\n` +
              `You started a *${state.teamKey}* form but never finished answering, boet.\n\n` +
              `❌ Finish it or cancel it — until then you're stuck here.\n\n` +
              `💡 *What to do:*\n` +
              `\`${prefix}crew apply ${state.teamKey}\` — start a fresh application\n` +
              `\`${prefix}crew withdraw ${state.appUid}\` — cancel the incomplete one`;
            break;
          case 'pending_approved':
            restrictionMsg =
              `🤖 *APPLICATION AUTO-APPROVED*\n\n` +
              `Your *${state.teamKey}* form made it past the bot review!\n\n` +
              `⏳ An admin will pull you into the group now-now.\n\n` +
              `❌ Sit tight — nothing else works until an admin finalises you.`;
            break;
          default:
            restrictionMsg =
              `⏳ *APPLICATION PENDING*\n\n` +
              `There's an application of yours an admin is reading.\n\n` +
              `❌ No other commands until this application is sorted, shame.\n\n` +
              `💡 *Crew commands you can use:*\n` +
              `\`${prefix}crew apply <team>\` — apply to another team\n` +
              `\`${prefix}crew withdraw <UID>\` — withdraw your application\n` +
              `\`${prefix}crew applicants <team>\` — check your app status`;
        }
        verdictReact(sock, from, msg, '🚫');
        return sock.sendMessage(from, { text: restrictionMsg }, { quoted: msg });
      }
    }
    
    // Owner bypass — owner can run every command, no permission gates, no
    // unblock messages, no DM-blocker restrictions, no group-only limits,
    // no NSFW gates, nothing. Owner is always allowed.
    //
    // THIS MUST NOT reference `extra` — the per-command context object
    // (`commandExtra`) is not built until further down, and the variable
    // named `extra` does not exist in this scope. Referencing it threw
    // `ReferenceError: extra is not defined` for EVERY command, which the
    // outer catch turned into "Something went stukkend — extra is not
    // defined". Use the same predicate commandExtra.isOwner is built from.
    if (!(isOwner(sender) || msg.key.fromMe)) {
      // Permission checks — every denial ends on 🚫 (not-allowed verdict).
      if (command.ownerOnly && !isOwner(sender) && !msg.key.fromMe) {
      verdictReact(sock, from, msg, '🚫');
      return sock.sendMessage(from, { text: config.messages.ownerOnly }, { quoted: msg });
    }
    
    if (command.modOnly && !isMod(sender) && !isOwner(sender)) {
      verdictReact(sock, from, msg, '🚫');
      return sock.sendMessage(from, { text: `${bold('Moderators only')} — this one's strictly for the mods, boet` }, { quoted: msg });
    }
    
    if (command.groupOnly && !isGroup) {
      verdictReact(sock, from, msg, '🚫');
      return sock.sendMessage(from, { text: config.messages.groupOnly }, { quoted: msg });
    }
    
    if (command.privateOnly && isGroup) {
      verdictReact(sock, from, msg, '🚫');
      return sock.sendMessage(from, { text: config.messages.privateOnly }, { quoted: msg });
    }
    
    // NSFW gate — commands flagged nsfw: true need the group opt-in
    // (.nsfw on). DMs are always allowed (it's the user's own chat);
    // owner bypasses everywhere.
    if (command.nsfw && isGroup && !isOwner(sender)) {
      const nsfwOn = database.getGroupSettings(from).nsfw;
      if (!nsfwOn) {
        verdictReact(sock, from, msg, '🚫');
        return sock.sendMessage(from, {
          text: `🔞 *NSFW OFF*\n\nNSFW commands are blocked in this group.\nAn admin can enable them with *${config.prefix || '.'}nsfw on*`
        }, { quoted: msg });
      }
    }
    
    if (command.adminOnly && !(await isAdmin(sock, sender, from, groupMetadata)) && !isOwner(sender)) {
      verdictReact(sock, from, msg, '🚫');
      return sock.sendMessage(from, { text: config.messages.adminOnly }, { quoted: msg });
    }
    
    if (command.botAdminNeeded) {
      const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
      if (!botIsAdmin) {
        verdictReact(sock, from, msg, '🚫');
        return sock.sendMessage(from, { text: config.messages.botAdminNeeded }, { quoted: msg });
      }
    }
    } // end: if (!extra.isOwner)

    // ── Command banner — branded image header before every command,
    //    like the Telegram bot. Fire-and-forget: a banner failure never
    //    delays or breaks the command. Gated by config.bannerMode.
    //    Commands that already send their own image (e.g. .menu) are
    //    skipped to avoid a duplicate banner. ──
    if (config.bannerMode && commandName !== 'menu' && !command.noBanner) {
      const { sendBanner } = require('./utils/banners');
      sendBanner(sock, from, msg, commandName).catch(() => {});
    }

    // Auto-typing (fire-and-forget — don't block command execution)
    // Runs for everyone including owner
    if (config.autoTyping) {
      sock.sendPresenceUpdate('composing', from).catch(() => {});
    }

    // Detect owner mentions in the message
    const msgMentions = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    const ownerMentioned = msgMentions.some(jid => isOwner(jid));
    
    // Execute command
    console.log(`Executing command: ${commandName} from ${sender}`);
    
    try {
      // Verdict state read by progressReaction to pick 🚫 vs ❌ vs ✅:
      //   failed      — sticky, set by extra.fail()
      //   denied      — sticky, set by extra.deny()
      //   replyVerdict— last reply classified ('none' | 'fail' | 'deny'),
      //                 reassigned on every reply so latest text wins
      const outcome = { failed: false, denied: false, replyVerdict: 'none' };
      const commandExtra = {
        from,
        sender,
        isGroup,
        groupMetadata,
        isOwner: isOwner(sender) || msg.key.fromMe,
        isOwnerMentioned: ownerMentioned,
        ownerMentions: msgMentions.filter(jid => isOwner(jid)),
        isAdmin: await isAdmin(sock, sender, from, groupMetadata),
        isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
        isMod: isMod(sender),
        sock,
        pushName: msg.pushName || null,
        // Display name for any jid — cached pushName, else "user …223".
        // Use this instead of rendering raw jid/lid digits in replies.
        who: nameCache.who,
        reply: async (text, opts) => {
          try {
            // Helpful-error safety net: if a command replies with ❌ and didn't
            // already include a Try/Usage/Example hint, append command.usage so
            // users aren't left guessing the right syntax.
            let outText = text;
            if (
              typeof outText === 'string' &&
              outText.startsWith('❌') &&
              !/(\*Try:\*|\*Usage:\*|Usage:|Example:)/i.test(outText) &&
              command?.usage
            ) {
              const pfx = config.prefix || '.';
              const cleanUsage = String(command.usage).replace(/^[.!]/, '');
              outText = `${outText}\n\n> 💡 *Try:* \`${pfx}${cleanUsage}\``;
            }
            // Forward optional extras (mentions, image, etc) so @tags
            // actually resolve to names instead of raw digits.
            const sent = await sock.sendMessage(from, { text: outText, ...(opts || {}) }, { quoted: msg });
            // Safety net: a ❌-leading reply marks the run failed, and a
            // permission-flavoured ❌ text ("only KAMI", "admins only"…)
            // escalates to denied — so no command can reply an error and
            // still end on ✅.
            outcome.replyVerdict = classifyReply(text);
            return sent;
          } catch (err) {
            console.error(`[REPLY ERROR] Failed to send to ${from}:`, err.message);
            throw err;
          }
        },
        edit: async (key, text) => {
          try {
            const sent = await sock.sendMessage(from, { text, edit: key });
            outcome.replyVerdict = classifyReply(text);
            return sent;
          } catch (err) {
            console.error(`[EDIT ERROR] Failed to edit in ${from}:`, err.message);
            throw err;
          }
        },
        react: async (emoji) => {
          try {
            return await sock.sendMessage(from, { react: { text: emoji, key: msg.key } });
          } catch (err) {
            console.error(`[REACT ERROR] Failed to react in ${from}:`, err.message);
          }
        },
        // Fire a reaction stage by name ('received' | 'generating' | 'done'
        // | 'confirm' | 'error' | 'deny') or pass a literal emoji to override
        // this command's set. `confirm` is the final ✅ verdict.
        stage: async (nameOrEmoji) => {
          try {
            const emoji = stageEmoji(command, nameOrEmoji);
            return await sock.sendMessage(from, { react: { text: emoji, key: msg.key } });
          } catch (err) {
            console.error(`[STAGE ERROR] Failed to react in ${from}:`, err.message);
          }
        },
        // Report failure from inside the command (for paths that reply an
        // error instead of throwing) — flips the final verdict to ❌.
        // Idempotent; optional reason is only logged.
        fail: (reason) => {
          outcome.failed = true;
          if (reason) console.log(`[CMD-FAIL] ${commandName}:`, reason);
        },
        // Report a permission/restriction rejection from inside the command —
        // flips the final verdict to 🚫 (wins over fail()). Idempotent.
        deny: (reason) => {
          outcome.denied = true;
          if (reason) console.log(`[CMD-DENY] ${commandName}:`, reason);
        }
      };

      await runWithReactions(command, { sock, from, msg, outcome }, () =>
        command.execute(sock, msg, args, commandExtra)
      );
      // Log successful command (existing audit + new agent logger)
      database.logCommand({
        command: commandName,
        args: args.join(' '),
        user: sender,
        group: isGroup ? from : null,
        isOwner: isOwner(sender) || msg.key.fromMe,
        isAdmin: await isAdmin(sock, sender, from, groupMetadata),
        success: true,
      });
      const { logCommand: logCmd } = require('./utils/botLogger');
      const startTime = commandExtra._cmdStart || Date.now();
      logCmd(commandName, sender, from, args, { ok: true }, Date.now() - startTime);
    } catch (cmdErr) {
      // Log failed command
      database.logCommand({
        command: commandName,
        args: args.join(' '),
        user: sender,
        group: isGroup ? from : null,
        isOwner: isOwner(sender) || msg.key.fromMe,
        isAdmin: await isAdmin(sock, sender, from, groupMetadata),
        success: false,
        error: cmdErr.message,
      });
      const { logCommand: logCmd, logError } = require('./utils/botLogger');
      const startTime = (typeof commandExtra !== 'undefined' && commandExtra._cmdStart) || Date.now();
      logCmd(commandName, sender, from, args, { ok: false, error: cmdErr.message }, Date.now() - startTime);
      logError(cmdErr, { command: commandName, sender, from, args: args.join(' ') });
      throw cmdErr;
    }
    
  } catch (error) {
    console.error('Error in message handler:', error);
    
    // Don't send error messages for rate limit errors
    if (error.message && error.message.includes('rate-overlimit')) {
      console.warn('⚠️ Rate limit reached. Skipping error message.');
      return;
    }
    
    try {
      // NEVER leak raw JS internals to the user. "extra is not defined" and
      // friends are meaningless to them and only make the bot look broken;
      // the real message goes to the panel log (logError above) where it can
      // actually be acted on.
      const detail = (error && error.userMessage) || null;
      await sock.sendMessage(msg.key.remoteJid, {
        text: detail
          ? `${config.messages.error}\n_${detail}_`
          : config.messages.error
      }, { quoted: msg });
    } catch (e) {
      // Don't log rate limit errors when sending error messages
      if (!e.message || !e.message.includes('rate-overlimit')) {
        console.error('Error sending error message:', e);
      }
    }
  }
};

// Group participant update handler
const handleGroupUpdate = async (sock, update) => {
  try {
    const { id, participants, action, author } = update;
    
    // Validate group JID before processing
    if (!id || !id.endsWith('@g.us')) {
      return;
    }

    // Members kicked back out for violating a ban this event — skip their welcome
    const bannedKicked = new Set();
    
    // Crew sync — auto-add/remove from crew DB based on group membership.
    // Runs BEFORE the welcome/goodbye early-return so it always fires.
    // 'leave' is treated as 'remove' (Baileys versions differ).
    try {
      if (action === 'add' || action === 'remove' || action === 'leave') {
        for (const participant of participants) {
          const jid = typeof participant === 'string' ? participant : (participant.id || participant.jid || participant.participant);
          if (!jid || jid === sock.user?.id) continue;
          
          // Join-gate ledger cleanup — when someone leaves or is removed
          // by a HUMAN/self (not by the bot's own kick, which must keep
          // its 'kicked' marker for rejoin recognition), clear their entry
          // so a future legitimate join starts fresh
          if (joinGate.isWatched(id) && (action === 'remove' || action === 'leave')) {
            const actorJid = author || participant;
            const botDigits = String(sock.user?.id || '').split('@')[0].replace(/\D/g, '');
            const actorDigits = String(actorJid || '').split('@')[0].replace(/\D/g, '');
            const actorIsBot = botDigits && actorDigits === botDigits;
            if (!actorIsBot) {
              try { joinGate.removeLedger(id, jid); } catch (e) {}
            }
          }

          // Build JID variants for matching (handle LID/PN)
          const jidVariants = buildComparableIds(jid);
          let isInCrew = jidVariants.some(v => database.getCrewMember(id, v));

          // Also check if ANY existing crew member matches this person's phone number
          // (covers LID↔PN mismatch when mapping files are missing)
          if (!isInCrew) {
            const incomingNum = jid.split(':')[0].split('@')[0].replace(/\D/g, '');
            if (incomingNum) {
              const teamMembers = database.getTeam(id)?.members || {};
              for (const [memberJid] of Object.entries(teamMembers)) {
                const memberNum = memberJid.split(':')[0].split('@')[0].replace(/\D/g, '');
                if (memberNum && memberNum === incomingNum) {
                  isInCrew = true;
                  break;
                }
              }
            }
          }
          
          if (action === 'add') {
            // ── Join-gate — security-group membership gatekeeper ──
            // Evaluates EVERY join into the four security groups: bot-added
            // / bot-invited / pending / accepted pass; anyone else (human
            // admin invites, leaked links) is kicked + DM'd + 48h grace.
            // Runs first — a gatekeeper kick must win over the welcome.
            if (joinGate.isWatched(id)) {
              try {
                const gateKicked = await joinGate.evaluateJoin(sock, id, jid, author);
                if (gateKicked) {
                  // skip the welcome for gate-kicked joiners (same pattern
                  // as the kick-ban enforcement below)
                  bannedKicked.add(jid);
                  for (const v of jidVariants) bannedKicked.add(v);
                }
              } catch (gateErr) {
                console.error('[JOIN-GATE] hook error:', gateErr.message);
              }
            }

            // ── Kick-ban enforcement ──────────────────────
            // Owner-kicked members: anyone else re-adding them (native UI,
            // invite join, another admin) gets them kicked straight back out.
            // Only the owner can lift the ban by re-adding them.
            const banVariants = [jid, ...jidVariants];
            const banned = banVariants.some(v => database.isBanned(id, v));
            const actorDigits = String(author || '').split(':')[0].split('@')[0].replace(/\D/g, '');
            const actorIsOwner = !!actorDigits &&
              (config.ownerNumber || []).some(n => n.replace(/\D/g, '') === actorDigits);

            if (banned) {
              if (actorIsOwner) {
                // Owner re-added them — lift ban, restore protection
                for (const v of banVariants) database.unbanMember(id, v);
                database.addOwnerAddedMember(id, jid, author);
                console.log(`[KICK BAN] Owner re-added banned member ${jid.split('@')[0]} in ${id} — ban lifted, protected`);
              } else {
                console.log(`[KICK BAN] Banned member ${jid.split('@')[0]} re-added to ${id} by ${author || 'unknown'} — removing`);
                let removed = false;
                try {
                  for (const v of banVariants) _botKicked.add(v);
                  setTimeout(() => { for (const v of banVariants) _botKicked.delete(v); }, 5000);
                  const { normalizeJidWithLid } = require('./utils/jidHelper');
                  const candidates = [];
                  const strippedJid = jid.replace(/:\d+@/, '@');
                  if (strippedJid !== jid) candidates.push(strippedJid);
                  try {
                    const resolved = normalizeJidWithLid(jid);
                    if (resolved && resolved !== jid && resolved !== strippedJid) candidates.push(resolved);
                  } catch {}
                  for (const v of banVariants) if (!candidates.includes(v)) candidates.push(v);
                  candidates.push(jid);
                  const banKick = await groupAction(sock, id, candidates, 'remove');
                  removed = banKick.ok;
                } catch (e) {
                  console.error(`[KICK BAN] Remove failed for ${jid.split('@')[0]}:`, e.message);
                }

                const bannedNum = jid.split(':')[0].split('@')[0];
                bannedKicked.add(jid);
                for (const v of banVariants) bannedKicked.add(v);

                // Group message — they tried sneaking back in
                try {
                  await sock.sendMessage(id, {
                    text:
                      `🚫 *NAH BRU* 💀\n\n` +
                      `@${bannedNum} was kicked by KAMI and tried sneaking back in\n\n` +
                      (removed
                        ? `Kicked them straight back out — only KAMI re-adds them, boet\n\n`
                        : `I'm not admin here so I couldn't kick them — KAMI, sort it hey\n\n`) +
                      `${voice.say('tease')}`,
                    mentions: [jid],
                  });
                } catch {}

                // DM the owner
                // DM the owner — ownerDmTargets() resolves the LOCAL-form
                // config numbers to real jids (the raw `${oNum}@s.whatsapp.net`
                // build produced invalid jids, so this DM never arrived).
                for (const oJid of ownerDmTargets()) {
                  try {
                    await sock.sendMessage(oJid, {
                      text: removed
                        ? `dY>��,? *KICK BAN* dY'�\n\n` +
                          `@${bannedNum} tried sneaking back into a group\n\n` +
                          `Kicked them straight back out, ${voice.tag('neutral')}`
                        : `�s��,? *KICK BAN* dY'?\n\n` +
                          `@${bannedNum} (banned) got re-added to a group\n\n` +
                          `I'm not admin there so I couldn't kick them back out �?" sort me out hey`,
                      mentions: [jid],
                    });
                  } catch {}
                }

                database.logProtection({
                  action: 'ban-enforce',
                  target: jid,
                  triggeredBy: author || 'unknown',
                  group: id,
                  result: removed ? 'kicked' : 'failed',
                });
                continue; // skip crew sync / protection for the kicked member
              }
            } else if (actorIsOwner) {
              // Owner added via native WhatsApp UI — mark for kick protection
              database.addOwnerAddedMember(id, jid, author);
              console.log(`[MEMBER PROTECTION] Owner-native add of ${jid.split('@')[0]} in ${id} — marked protected`);
            }

            if (!isInCrew) {
              database.addCrewMember(id, jid, {
                role: 'member',
                joined: Date.now(),
                addedBy: 'auto-sync',
                accepted: false,
                inGroup: true,
              });
              console.log(`[CREW SYNC] Auto-added ${jid.split('@')[0]} to ${id}`);
            } else {
              // Already in crew DB — update inGroup status (e.g. manually added after accept)
              const member = database.getCrewMember(id, jid);
              if (member && !member.inGroup) {
                database.updateCrewMember(id, jid, { inGroup: true });
                console.log(`[CREW SYNC] Updated ${jid.split('@')[0]} inGroup → true in ${id}`);
              }
            }

            // ── New-member protection reset ──
            // Someone (re)joined the group — reset their firstSeen so the
            // 14-day inactiveWindow new-member guard starts fresh. Without
            // this, a re-added member keeps a stale firstSeen from a previous
            // stint and can be auto-kicked for inactivity immediately.
            try {
              const variantDigits = [...new Set(jidVariants.map(v => digitsOf(v)).filter(Boolean))];
              if (variantDigits.length) resetFirstSeen(variantDigits);
            } catch (e) {
              console.error('[FIRSTSEEN] reset failed for', jid, '—', e.message);
            }

            // ── Auto-repromote protected admins on rejoin ────
            // Skip if the owner demoted them — their demotion stands
            const wasPromoted = [jid, ...jidVariants].some(v => database.isOwnerPromotedAdmin(id, v));
            const wasDemoted = [jid, ...jidVariants].some(v => database.isOwnerDemoted(id, v));
            if (wasPromoted && !wasDemoted) {
              console.log(`[MEMBER PROTECTION] Protected admin ${jid.split('@')[0]} rejoined ${id} — auto-promoting`);
              const rePromote = await groupAction(sock, id, [jid], 'promote');
              if (rePromote.ok) {
                await sock.sendMessage(jid, {
                  text:
                    `👑 *WELCOME BACK*\n\n` +
                    `You're the admin again\n` +
                    `_Yoh, KAMI-Bot never forgets who put you there 💀_`,
                });
              } else {
                console.error(`[MEMBER PROTECTION] Failed to auto-promote ${jid.split('@')[0]}: ${rePromote.error}`);
              }
            }
          } else if (action === 'remove' || action === 'leave') {
            // Bridge LID/PN/device-suffix mismatches — check all JID variants
            const allVariants = [jid, ...jidVariants];
            const wasBotKicked = allVariants.some(v => _botKicked.has(v));
            const isProtected = allVariants.some(v => database.isOwnerProtected(id, v));
            const allDigits = [...new Set(allVariants.map(v => String(v).split(':')[0].split('@')[0].replace(/\D/g, '')).filter(Boolean))];
            const ownerDigits = new Set((config.ownerNumber || []).map(n => n.replace(/\D/g, '')).filter(Boolean));
            const isOwnerKicked = allDigits.some(d => ownerDigits.has(d));

            if (isInCrew) {
              // Remove from crew DB on leave/kick so group membership stays the source of truth
              let removedCount = 0;
              for (const variant of allVariants) {
                if (database.getCrewMember(id, variant)) {
                  database.removeCrewMember(id, variant);
                  removedCount++;
                }
              }
              if (!removedCount && allDigits.length) {
                const teamMembers = database.getCrewMembers(id) || {};
                for (const memberJid of Object.keys(teamMembers)) {
                  const memberNum = memberJid.split(':')[0].split('@')[0].replace(/\D/g, '');
                  if (memberNum && allDigits.includes(memberNum)) {
                    database.removeCrewMember(id, memberJid);
                    removedCount++;
                  }
                }
              }
              console.log(`[CREW SYNC] Removed ${jid.split('@')[0]} from ${id} (${action}, ${removedCount} entry)`);
            }

            // ── Owner Kick Protection ──────────────────────
            // If someone external kicked the owner, re-add them
            if (isOwnerKicked && !wasBotKicked) {
              console.log(`[OWNER PROTECTION] External kick of owner ${jid.split('@')[0]} from ${id} — re-adding`);
              let reAdded = false;
              // Try to re-add the owner (strip device suffix first, then LID fallback)
              const tryAddOwner = async (jidToAdd) => {
                const candidateJids = [];
                const stripped = jidToAdd.replace(/:\d+@/, '@');
                if (stripped !== jidToAdd) candidateJids.push(stripped);
                try {
                  const { normalizeJidWithLid, buildComparableIds } = require('./utils/jidHelper');
                  const resolved = normalizeJidWithLid(jidToAdd);
                  if (resolved && resolved !== jidToAdd && resolved !== stripped) candidateJids.push(resolved);
                  for (const v of buildComparableIds(jidToAdd)) {
                    if (!candidateJids.includes(v)) candidateJids.push(v);
                  }
                } catch {}
                candidateJids.push(jidToAdd);
                const ownerAdd = await groupAction(sock, id, candidateJids, 'add');
                return ownerAdd.ok;
              };

              reAdded = await tryAddOwner(jid);
              database.logProtection({
                action: 'kick',
                target: jid,
                triggeredBy: 'unknown',
                group: id,
                result: reAdded ? 'owner-re-added' : 'failed',
              });
              continue; // Skip other protection checks
            }

            // ── Owner-Protected Member Removal ────────────
            // Owner removing them (any method) is deliberate — clear protection,
            // don't re-add. Anyone else removing a protected member → re-add.
            let kickProtectionFired = false;
            const removeActorDigits = String(author || '').split(':')[0].split('@')[0].replace(/\D/g, '');
            const removeActorIsOwner = !!removeActorDigits &&
              (config.ownerNumber || []).some(n => n.replace(/\D/g, '') === removeActorDigits);
            if (isProtected && removeActorIsOwner && !wasBotKicked) {
              // Owner removed a protected member via native UI — respect it
              for (const v of [jid, ...allVariants]) {
                database.removeOwnerAddedMember(id, v);
                database.removeOwnerPromotedAdmin(id, v);
              }
              console.log(`[MEMBER PROTECTION] Owner removed protected member ${jid.split('@')[0]} from ${id} — protection cleared`);
              database.logProtection({
                action: 'kick',
                target: jid,
                triggeredBy: author,
                group: id,
                result: 'owner-removed-protection-cleared',
              });
              continue;
            }
            if (isProtected && !wasBotKicked) {
              // Exit-method check — Baileys delivers every exit as action:'remove'
              // but `author` tells us HOW it happened:
              //   author = human admin → kicked via native WhatsApp UI
              //   author = undefined   → they left the group voluntarily
              // bot-command kicks never reach here (_botKicked marker upstream)
              if (!author) {
                // Left on purpose — no re-add offer. kickProtectionFired stays
                // false so the left-tracker below notifies the owner as designed.
                console.log(`[MEMBER PROTECTION] Protected member ${jid.split('@')[0]} left ${id} voluntarily — no re-add offer`);
              } else {
                kickProtectionFired = true;
                console.log(`[MEMBER PROTECTION] Protected member ${jid.split('@')[0]} kicked from ${id} by ${author} — sending re-add offer`);

                // A protected admin removed by another admin is restored
                // automatically. Three separate attempts earn three private
                // warnings; attempt four triggers a demotion attempt.
                const strike = database.incrementKickAttempts(id, jid, author);
                const readd = await groupAction(
                  sock, id, protectionDm.candidatesFor(jid), 'add'
                );
                let violatorDemote = { ok: false, error: 'warning threshold not reached' };
                if (strike >= 4) {
                  const { buildComparableIds } = require('./utils/jidHelper');
                  violatorDemote = await groupAction(
                    sock, id, [author, ...buildComparableIds(author)], 'demote'
                  );
                  if (violatorDemote.ok) database.resetKickAttempts(id, jid, author);
                }

                // Log what WhatsApp actually accepted; do not claim a restore
                // or demotion merely because the API call resolved.
                database.logProtection({
                  action: 'kick',
                  target: jid,
                  triggeredBy: author,
                  group: id,
                  result: strike >= 4
                    ? (violatorDemote.ok ? 'readded-and-violator-demoted' : readd.ok ? 'readded-demote-failed' : 'readd-and-demote-failed')
                    : (readd.ok ? `readded-warning-${strike}` : `readd-failed-warning-${strike}`),
                });

                const warningText = strike >= 4
                  ? (violatorDemote.ok
                    ? `🚨 *YOU'VE BEEN DEMOTED*\n\nYou repeatedly kicked a protected KAMI admin after three private warnings. You're no longer a group admin.`
                    : `🚨 *FINAL WARNING*\n\nYou repeatedly kicked a protected KAMI admin after three private warnings. I couldn't demote you — check that the bot is a group admin.`)
                  : `⚠️ *WARNING ${strike}/3 — DO NOT KICK PROTECTED ADMINS*\n\nYou removed a member promoted by the owner. The bot has ${readd.ok ? 'added them back' : 'tried to add them back but WhatsApp refused'}; protection remains active.\n\n${strike < 3 ? `This is warning ${strike} of 3. Another attempt will earn another warning; a further attempt after all three warnings will trigger demotion.` : `This is your third warning. One more attempt will trigger demotion.`}`;
                try {
                  await sock.sendMessage(author, { text: warningText });
                } catch (e) {
                  console.error('[MEMBER PROTECTION] violator warning DM failed:', e.message);
                }

                if (!readd.ok) {
                  // Keep a fallback for privacy-restricted adds; the member
                  // can accept the invite flow, while the owner is alerted.
                  try { await protectionDm.offerReadd(sock, id, jid, author); } catch (e) {
                    console.error('[MEMBER PROTECTION] re-add fallback failed:', e.message);
                  }
                } else {
                  try {
                    await sock.sendMessage(jid, {
                      text: `🛡️ *YOU'RE BACK*\n\nYou were removed from the group, but KAMI-Bot automatically added you back. Your admin protection is still active.`,
                    });
                  } catch (e) {}
                }

                try {
                  await sock.sendMessage(id, {
                    text: strike >= 4
                      ? (violatorDemote.ok
                        ? `🛡️ *PROTECTED ADMIN RESTORED*\n\n${mention(author)} was demoted after four attempts to remove ${mention(jid)}.\n${readd.ok ? 'The protected admin is back in the group.' : 'I could not add the protected admin back automatically.'}`
                        : `🛡️ *PROTECTION ALERT*\n\n${mention(author)} tried to remove protected admin ${mention(jid)} again.\n${readd.ok ? 'The protected admin is back.' : 'I could not add them back automatically.'}\nI could not demote the perpetrator — check that I am an admin.`)
                      : `🛡️ *PROTECTED ADMIN RESTORED*\n\n${mention(jid)} was removed by ${mention(author)}.\n${readd.ok ? 'I added them back.' : 'I could not add them back automatically.'}\nPrivate warning ${Math.min(strike, 3)}/3 sent to the perpetrator.`,
                    mentions: [jid, author],
                  });
                } catch (e) {}

                let kickGname = '';
                try { kickGname = await protectionDm.groupName(sock, id); } catch (e) {}
                let authorJid = author;
                try {
                  const { normalizeJidWithLid } = require('./utils/jidHelper');
                  authorJid = normalizeJidWithLid(author) || author;
                } catch (e) {}
                for (const ownerJid of ownerDmTargets()) {
                  try {
                    await sock.sendMessage(ownerJid, {
                      text:
                        `🛡️ *PROTECTION*\n\n` +
                        `${mention(authorJid)} removed protected admin ${mention(jid)} from *${kickGname || 'the group'}*.\n` +
                        `${readd.ok ? 'Bot re-added them.' : 'Automatic re-add failed; sent the member a fallback offer.'}\n` +
                        `${strike <= 3 ? `Private warning ${strike}/3 sent.` : violatorDemote.ok ? 'Perpetrator demoted after three warnings.' : 'Demotion failed; check bot admin status.'}`,
                      mentions: [jid, authorJid],
                    });
                  } catch (e) {}
                }
              }
            }

            // ── Protected Member Left Tracker ──────────────
            // If a protected member left voluntarily (not kicked by bot), notify owner
            // Skip if kick protection already handled this event
            if (!kickProtectionFired && isProtected && !wasBotKicked) {
              const memberNum = jid.split(':')[0].split('@')[0];
              let leftGname = '';
              try { leftGname = await protectionDm.groupName(sock, id); } catch (e) {}
              for (const ownerJid of ownerDmTargets()) {
                try {
                  await sock.sendMessage(ownerJid, {
                    text:
                      `👋 *MEMBER LEFT*\n\n` +
                      `@${memberNum} left *${leftGname || 'the group'}*\n\n` +
                      `_If they must stay, get KAMI to add them back hey_`,
                    mentions: [jid],
                  });
                } catch (e) {}
              }
            }
          }
        }
      }
      
      // Promote/Demote — sync teamAdmins list from WhatsApp group metadata
      if (action === 'promote' || action === 'demote') {
        // Check if this group is a crew team
        const teamMap = database.getTeamMap();
        const isCrewGroup = Object.values(teamMap).some(t => t.jid === id) ||
          Object.values(config.crewTeams || {}).some(t => t.jid === id);
        
        if (isCrewGroup) {
          try {
            const meta = await sock.groupMetadata(id).catch(() => null);
            if (meta && meta.participants) {
              for (const participant of participants) {
                const jid = typeof participant === 'string' ? participant : (participant.id || participant.jid || participant.participant);
                if (!jid) continue;
                const number = jid.replace(/@.*$/, '');
                
                if (action === 'promote') {
                  // Added as admin — add to teamAdmins
                  database.addTeamAdmin(number);
                  // Track which team this admin belongs to
                  const teamMap = database.getTeamMap();
                  for (const [abbrev, info] of Object.entries(teamMap)) {
                    if (info.jid === id) {
                      database.addTeamAdminTeam(number, abbrev);
                      break;
                    }
                  }
                  for (const [key, info] of Object.entries(config.crewTeams || {})) {
                    if (info.jid === id) {
                      database.addTeamAdminTeam(number, key);
                      break;
                    }
                  }
                  console.log(`[TEAM ADMIN SYNC] Auto-added ${number} (promoted in ${id})`);
                } else if (action === 'demote') {
                  // ── Owner Demote Protection ────────────────
                  // If someone external demoted the owner, re-promote them
                  const isTargetOwner = (config.ownerNumber || []).some(n => {
                    const ownerNum = n.replace(/\D/g, '');
                    return number === ownerNum;
                  });
                  if (isTargetOwner && !module.exports._botDemoted.has(jid)) {
                    console.log(`[OWNER PROTECTION] External demote of owner ${number} in ${id} — re-promoting`);
                    const ownerRePromote = await groupAction(sock, id, [jid], 'promote');
                    database.logProtection({
                      action: 'demote',
                      target: jid,
                      triggeredBy: author || 'unknown',
                      group: id,
                      result: ownerRePromote.ok ? 'owner-re-promoted' : 'owner-re-promote-failed',
                    });
                    continue; // Skip all other demote processing
                  }

                  // ── Owner-Promoted Admin Protection ────────
                  // Check if the demoted person is a protected admin (promoted by owner)
                  // For external demotes (not via .demote command), auto-repromote
                  if (database.isOwnerPromotedAdmin(id, jid)) {
                    const record = database.getOwnerPromotedAdmin(id, jid);
                    // Skip if the owner did this demotion (check via botDemoted tracking)
                    if (!module.exports._botDemoted.has(jid)) {
                      console.log(`[ADMIN PROTECTION] External demote of protected admin ${number} in ${id} — re-promoting`);
                      const adminRePromote = await groupAction(sock, id, [jid], 'promote');
                      // Log the protection event — result reflects reality
                      database.logProtection({
                        action: 'demote',
                        target: jid,
                        triggeredBy: author || 'unknown',
                        group: id,
                        result: adminRePromote.ok ? 're-promoted' : 're-promote-failed',
                      });
                      // Notify owner(s) — name the group (already-fetched
                      // meta.subject) and the demoter (event author, LID-resolved)
                      const demoteGname = (meta && meta.subject) || 'the group';
                      let demoterJid = author || null;
                      if (demoterJid) {
                        try {
                          const { normalizeJidWithLid } = require('./utils/jidHelper');
                          demoterJid = normalizeJidWithLid(demoterJid) || demoterJid;
                        } catch (e) {}
                      }
                      const demoterNum = demoterJid ? demoterJid.split(':')[0].split('@')[0] : null;
                      for (const ownerJid of ownerDmTargets()) {
                        try {
                        await sock.sendMessage(ownerJid, {
                          text:
                              `🛡️ *ADMIN PROTECTION* 💀\n\n` +
                              `@${number} got demoted in *${demoteGname}*${demoterNum ? ` by @${demoterNum}` : ''}\n` +
                              `You promoted them, so they're *protected*\n\n` +
                              `✅ KAMI-Bot put them straight back as admin\n` +
                              (demoterNum
                                ? `⚠️ If this keeps up, have a word with @${demoterNum}\n\n`
                                : `⚠️ If this keeps up, go check who's demoting admins\n\n`) +
                              `${voice.say('tease')}`,
                            mentions: demoterNum ? [jid, demoterJid] : [jid],
                          });
                        } catch (e) {}
                      }
                      continue; // Skip teamAdmin sync — we just re-promoted
                    }
                    // Owner did it via .demote — command already removed protection
                    database.removeOwnerPromotedAdmin(id, jid);
                  }

                  // Removed as admin — check if still admin in ANY crew group
                  let stillAdminAnywhere = false;
                  const allTeams = { ...teamMap };
                  for (const [key, info] of Object.entries(config.crewTeams || {})) {
                    if (!allTeams[key]) allTeams[key] = info;
                  }
                  
                  // Parallelize metadata fetches for all teams
                  const teamMetas = await Promise.all(
                    Object.values(allTeams).map(teamInfo =>
                      sock.groupMetadata(teamInfo.jid).catch(() => null)
                    )
                  );
                  
                  for (const teamMeta of teamMetas) {
                    if (teamMeta && teamMeta.participants) {
                      const found = teamMeta.participants.find(p => {
                        const pJid = p.id || p.jid;
                        return pJid === jid && (p.admin === 'admin' || p.admin === 'superadmin');
                      });
                      if (found) {
                        stillAdminAnywhere = true;
                        break;
                      }
                    }
                  }
                  
                  if (!stillAdminAnywhere) {
                    database.removeTeamAdmin(number);
                    database.removeAutoUnblockedTeamAdmin(jid);
                    // Remove from all team mappings
                    const teamMap = database.getTeamMap();
                    for (const [abbrev] of Object.entries(teamMap)) {
                      database.removeTeamAdminTeam(number, abbrev);
                    }
                    for (const [key] of Object.entries(config.crewTeams || {})) {
                      database.removeTeamAdminTeam(number, key);
                    }
                    console.log(`[TEAM ADMIN SYNC] Removed ${number} (no longer admin anywhere)`);
                  }
                }
              }
            }
          } catch (e) {
            console.error('[TEAM ADMIN SYNC] Error:', e.message);
          }
        }
      }
    } catch (crewErr) {
      console.error('[CREW SYNC] Error:', crewErr.message);
    }
    
    const groupSettings = database.getGroupSettings(id);
    
    if (!groupSettings.welcome && !groupSettings.goodbye) return;
    
    const groupMetadata = await getGroupMetadata(sock, id);
    if (!groupMetadata) return; // Skip if metadata unavailable (forbidden or error)
    
    // Helper to extract participant JID
    const getParticipantJid = (participant) => {
      if (typeof participant === 'string') {
        return participant;
      }
      if (participant && participant.id) {
        return participant.id;
      }
      if (participant && typeof participant === 'object') {
        // Try to find JID in object
        return participant.jid || participant.participant || null;
      }
      return null;
    };
    
    for (const participant of participants) {
      const participantJid = getParticipantJid(participant);
      if (!participantJid) {
        console.warn('Could not extract participant JID:', participant);
        continue;
      }
      
      const participantNumber = participantJid.split('@')[0];

      // Banned member kicked straight back out this event — no welcome for them
      if (bannedKicked.has(participantJid)) continue;
      
      if (action === 'add' && groupSettings.welcome) {
        // Hoisted out of the try — the catch fallback below must read it too
        let displayName = participantNumber || 'User';
        try {
          // Find participant info
          const participantInfo = groupMetadata.participants.find(p => {
            const pId = p.id || p.jid || p.participant;
            const pPhone = p.phoneNumber;
            return pId === participantJid || 
                   pId?.split('@')[0] === participantNumber ||
                   pPhone === participantJid ||
                   pPhone?.split('@')[0] === participantNumber;
          });
          
          // Use real phone number from group metadata if available (not @lid garbage)
          const realPhone = participantInfo?.phoneNumber || participantNumber;
          
          // Get group name and description
          const groupName = groupMetadata.subject || 'the group';
          const groupDesc = groupMetadata.desc || 'No description';
          
          // Get current time string (SAST — the container clock is UTC)
          const now = new Date();
          const timeString = fmtTime(now, { 
            hour: '2-digit', 
            minute: '2-digit',
            hour12: true 
          }, 'en-US');
          
          // Resolve display name (username > contact name > formatted phone)
          try {
            displayName = resolveDisplayName(participantJid, realPhone, participantInfo, sock);
          } catch {
            displayName = participantNumber || 'User';
          }
          
          // Create formatted welcome message
          const joinedDate = fmtDate(Date.now(), { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US');
          const welcomeMsg = [
            `*New Member*`,
            `Welcome ${mention(participantJid)} to *${groupName}*`,
            `Member #${groupMetadata.participants.length + 1} | ${joinedDate}`,
            '',
            `_${voice.lead('affirm')}, enjoy your stay chommie_ 💀`,
          ].join('\n');
          
          // Fetch user profile pic (buffer)
          let userAvatarBuf = null;
          try {
            const userPicUrl = await sock.profilePictureUrl(participantJid, 'image');
            const userPicRes = await axios.get(userPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
            userAvatarBuf = Buffer.from(userPicRes.data);
          } catch (e) { /* no pic available */ }
          
          // Fetch group profile pic as background
          let bgBuffer = null;
          const groupJidSafe = id.replace(/[^a-zA-Z0-9]/g, '_');
          const customWelcomePath = path.join(__dirname, `utils/images/welcome/${groupJidSafe}.jpg`);
          const globalWelcomePath = path.join(__dirname, 'utils/images/welcome/global.jpg');
          const fallbackWelcomePath = path.join(__dirname, 'utils/welcome_image.jpg');
          
          // Security groups always use group PP — skip custom image
          const isSecurityGroup = Object.values(config.crewTeams || {}).some(t => t.jid === id);
          
          if (isSecurityGroup) {
            // Security group: group PP only
            try {
              const groupPicUrl = await sock.profilePictureUrl(id, 'image');
              const groupPicRes = await axios.get(groupPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
              bgBuffer = Buffer.from(groupPicRes.data);
            } catch (e) {
              const fallbackPath = path.join(__dirname, 'Picsart_25-11-17_09-42-48-275.png');
              if (fs.existsSync(fallbackPath)) {
                bgBuffer = fs.readFileSync(fallbackPath);
              }
            }
          } else {
            // Non-crew groups: global image set via !setwelcomeimage > per-group override > static default > group pic > fallback
            if (fs.existsSync(globalWelcomePath)) {
              bgBuffer = fs.readFileSync(globalWelcomePath);
            } else if (fs.existsSync(customWelcomePath)) {
              bgBuffer = fs.readFileSync(customWelcomePath);
            } else if (fs.existsSync(fallbackWelcomePath)) {
              bgBuffer = fs.readFileSync(fallbackWelcomePath);
            } else {
              try {
                const groupPicUrl = await sock.profilePictureUrl(id, 'image');
                const groupPicRes = await axios.get(groupPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
                bgBuffer = Buffer.from(groupPicRes.data);
              } catch (e) {
                const fallbackPath = path.join(__dirname, 'Picsart_25-11-17_09-42-48-275.png');
                if (fs.existsSync(fallbackPath)) {
                  bgBuffer = fs.readFileSync(fallbackPath);
                }
              }
            }
          }
          
          // Build the image
          if (bgBuffer) {
            const ws = groupSettings.welcomeStyle || {};
            const joinedDate = fmtDate(Date.now(), { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US');
            const textLines = [
              { text: 'New Member', size: ws.fontSize || 56, bold: true, color: ws.textColor || '#ffffff' },
              { text: `Welcome to ${groupName}`, size: ws.subFontSize || 36, color: '#ffffff' },
              { text: `Member #${groupMetadata.participants.length} | ${joinedDate}`, size: 26, color: '#cccccc' },
            ];
            try {
            const resultBuffer = await buildImage(bgBuffer, {
              lines: textLines,
              position: 'bottom',
              avatar: userAvatarBuf,
              avatarSize: 150,
              bg: { color: 'rgba(0,0,0,0.45)', radius: 12, padding: 18 },
            });
              await sock.sendMessage(id, { image: resultBuffer, caption: welcomeMsg, mentions: [participantJid] });
            } catch (imgErr) {
              console.error('Welcome buildImage error:', imgErr.message);
              // Fall back to text welcome — don't leave the member with nothing
              try {
                let message = groupSettings.welcomeMessage || `${greet()} @user! 👋\n${lekker()} to have you in @group!`;
                message = message.replace('@user', `@${displayName}`);
                message = message.replace('@group', groupMetadata.subject || 'the group');
                await sock.sendMessage(id, { text: message, mentions: [participantJid] });
              } catch (e) {
                console.error('Welcome text fallback error:', e.message);
              }
            }
          } else {
            console.error('Welcome: no bgBuffer available');
          }
        } catch (welcomeError) {
          // Fallback to text message if image generation fails
          console.error('Welcome image error:', welcomeError);
          let message = groupSettings.welcomeMessage || `${greet()} @user! 👋\n${lekker()} to have you in @group!`;
          message = message.replace('@user', `@${displayName}`);
          message = message.replace('@group', groupMetadata.subject || 'the group');
          
          await sock.sendMessage(id, { 
            text: message, 
            mentions: [participantJid] 
          });
        }
      } else if (action === 'remove' && groupSettings.goodbye) {
        // Hoisted out of the try — the catch fallback below must read it too
        let displayName = participantNumber || 'User';
        try {
          // Find participant info
          const participantInfo = groupMetadata.participants.find(p => {
            const pId = p.id || p.jid || p.participant;
            const pPhone = p.phoneNumber;
            return pId === participantJid || 
                   pId?.split('@')[0] === participantNumber ||
                   pPhone === participantJid ||
                   pPhone?.split('@')[0] === participantNumber;
          });
          
          // Use real phone number from group metadata if available
          const realPhone = participantInfo?.phoneNumber || participantNumber;
          
          // Resolve display name (username > contact name > formatted phone)
          try {
            displayName = resolveDisplayName(participantJid, realPhone, participantInfo, sock);
          } catch {
            displayName = participantNumber || 'User';
          }
          
          // Get group name
          const groupName = groupMetadata.subject || 'the group';
          
          // Fetch user profile pic (buffer)
          let userAvatarBuf = null;
          try {
            const userPicUrl = await sock.profilePictureUrl(participantJid, 'image');
            const userPicRes = await axios.get(userPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
            userAvatarBuf = Buffer.from(userPicRes.data);
          } catch (e) { /* no pic */ }
          
          // Create goodbye text
          const leftDate = fmtDate(Date.now(), { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US');
          const goodbyeMsg = [
            `*Goodbye*`,
            `Farewell ${mention(participantJid)} from *${groupName}*`,
            `Member #${Math.max(1, groupMetadata.participants.length - 1)} | ${leftDate}`,
            '',
            `_${voice.lead('neutral')}, we'll miss you hey._ 💀`,
          ].join('\n');
          
          // Fetch background image: custom > group pic > fallback
          let bgBuffer = null;
          const groupJidSafeGbye = id.replace(/[^a-zA-Z0-9]/g, '_');
          const customGoodbyePath = path.join(__dirname, `utils/images/goodbye/${groupJidSafeGbye}.jpg`);
          const fallbackGoodbyePath = path.join(__dirname, 'utils/goodbye_image.jpg');
          
          // Security groups always use group PP — skip custom image
          const isSecurityGroupGbye = Object.values(config.crewTeams || {}).some(t => t.jid === id);
          
          if (isSecurityGroupGbye) {
            // Security group: group PP only
            try {
              const groupPicUrl = await sock.profilePictureUrl(id, 'image');
              const groupPicRes = await axios.get(groupPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
              bgBuffer = Buffer.from(groupPicRes.data);
            } catch (e) {
              const fallbackPath = path.join(__dirname, 'Picsart_25-11-17_09-42-48-275.png');
              if (fs.existsSync(fallbackPath)) {
                bgBuffer = fs.readFileSync(fallbackPath);
              }
            }
          } else {
            // Other groups: per-group custom image > global fallback > group pic > fallback
            if (fs.existsSync(customGoodbyePath)) {
              bgBuffer = fs.readFileSync(customGoodbyePath);
            } else if (fs.existsSync(fallbackGoodbyePath)) {
              bgBuffer = fs.readFileSync(fallbackGoodbyePath);
            } else {
              try {
                const groupPicUrl = await sock.profilePictureUrl(id, 'image');
                const groupPicRes = await axios.get(groupPicUrl, { responseType: 'arraybuffer', timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
                bgBuffer = Buffer.from(groupPicRes.data);
              } catch (e) {
                const fallbackPath = path.join(__dirname, 'Picsart_25-11-17_09-42-48-275.png');
                if (fs.existsSync(fallbackPath)) {
                  bgBuffer = fs.readFileSync(fallbackPath);
                }
              }
            }
          }
          
          // Build the image
          if (bgBuffer) {
            const gs = groupSettings.goodbyeStyle || {};
            const leftDate = fmtDate(Date.now(), { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US');
            const textLines = [
              { text: 'Goodbye', size: gs.fontSize || 56, bold: true, color: gs.textColor || '#ffffff' },
              { text: `Farewell from ${groupName}`, size: gs.subFontSize || 36, color: '#ffffff' },
              { text: `Member #${groupMetadata.participants.length} | ${leftDate}`, size: 26, color: '#cccccc' },
            ];
            const resultBuffer = await buildImage(bgBuffer, {
              lines: textLines,
              position: 'bottom',
              avatar: userAvatarBuf,
              avatarSize: 180,
              bg: { color: gs.bgColor || 'rgba(0,0,0,0.55)', radius: 16, padding: 28 },
            });
            await sock.sendMessage(id, { image: resultBuffer, caption: goodbyeMsg, mentions: [participantJid] });
          }
        } catch (goodbyeError) {
          // Fallback to simple goodbye message
          console.error('Goodbye error:', goodbyeError);
          const goodbyeMsg = `_${voice.lead('neutral')}_ @${displayName} 👋\n_Go well, chommie._ 💀`;
          
          await sock.sendMessage(id, { 
            text: goodbyeMsg, 
            mentions: [participantJid] 
          });
        }
      }
    }

  } catch (error) {
    // Silently handle forbidden errors and other group metadata errors
    if (error.message && (
      error.message.includes('forbidden') || 
      error.message.includes('403') ||
      error.statusCode === 403 ||
      error.output?.statusCode === 403 ||
      error.data === 403
    )) {
      // Silently skip forbidden groups
      return;
    }
    // Only log non-forbidden errors
    if (!error.message || !error.message.includes('forbidden')) {
      console.error('Error handling group update:', error);
    }
  }
};

// Antilink handler
const handleAntilink = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antilink) return;
    
    // Unwrap message containers (view once, ephemeral, document with caption, etc.)
    const content = getMessageContent(msg);
    if (!content) return;
    
    const body = content.conversation || 
                 content.extendedTextMessage?.text || 
                 content.imageMessage?.caption || 
                 content.videoMessage?.caption || '';
    
    if (!body || !body.trim()) return;
    
    // Link detection — only matches explicit URLs (http/https/www) or known TLDs
    // Avoids false positives on file.txt, bot.name, abbreviations, etc.
    const linkPattern = /(https?:\/\/|www\.)\S+|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+(?:com|co\.za|org|net|edu|gov|mil|info|biz|io|me|tv|cc|uk|za|us|de|fr|jp|cn|br|in|au|ca)\b(?:\/\S*)?/i;
    
    if (!linkPattern.test(body)) return;
    
    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    
    if (senderIsAdmin || senderIsOwner) return;
    
    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    const action = (groupSettings.antilinkAction || 'delete').toLowerCase();
    
    if (action === 'kick' && botIsAdmin) {
      try {
        await sock.sendMessage(from, { delete: msg.key });
        // Mark as bot-initiated so protection doesn't re-add (prevents loop)
        _botKicked.add(sender);
        setTimeout(() => _botKicked.delete(sender), 5000);
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, { 
          text: `🔗 _Anti-link triggered. Link removed, ${voice.tag('neutral')}._`,
          mentions: [sender]
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to kick for antilink:', e);
      }
    } else if (action === 'warn' && botIsAdmin) {
      try {
        await sock.sendMessage(from, { delete: msg.key });
        
        const warningData = database.addWarning(from, sender, 'Posted a link (Anti-link)');
        const warnCount = warningData.count;
        const maxWarnings = config.maxWarnings || 3;
        
        if (warnCount >= maxWarnings) {
          // Mark as bot-initiated so protection doesn't re-add (prevents loop)
          _botKicked.add(sender);
          setTimeout(() => _botKicked.delete(sender), 5000);
          const antilinkKick = await groupAction(sock, from, [sender], 'remove');
          if (antilinkKick.ok) {
            await sock.sendMessage(from, {
              text: `🚫 *ANTI-LINK, HEY*\n\n${bold('REMOVED')} @${sender.split('@')[0]}\n\n_Reason: 3 links dropped, that's enough_\n\n_That was your last warning shame._`,
              mentions: [sender]
            }, { quoted: msg });
            database.clearWarnings(from, sender);
          } else {
            // Honest: refused kicks resolve without throwing — warnings stay
            // for someone still in the group
            await sock.sendMessage(from, {
              text: `🚫 *ANTI-LINK, HEY*\n\n@${sender.split('@')[0]} hit the limit but I couldn't kick them (${antilinkKick.error || 'not allowed'})\n\n_KAMI, check my admin status shame — warnings stay._`,
              mentions: [sender]
            }, { quoted: msg });
          }
        } else {
          const remaining = maxWarnings - warnCount;
          await sock.sendMessage(from, { 
            text: `🚫 *ANTI-LINK WARNING ${warnCount}/${maxWarnings}*\n\n@${sender.split('@')[0]} — no links in this group!\n\n_${remaining} more and you're gone, shame._`,
            mentions: [sender]
          }, { quoted: msg });
        }
      } catch (e) {
        console.error('Failed to warn for antilink:', e);
      }
    } else {
      try {
        await sock.sendMessage(from, { delete: msg.key });
        await sock.sendMessage(from, { 
          text: `🔗 _Anti-link triggered. Link removed, ${voice.tag('neutral')}._`,
          mentions: [sender]
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to delete message for antilink:', e);
      }
    }
  } catch (error) {
    console.error('Error in antilink handler:', error);
  }
};


// Anti-group mention handler
const handleAntigroupmention = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    
    const groupSettings = database.getGroupSettings(from);
    
    if (!groupSettings.antigroupmention) return;
    
    // Unwrap message containers first
    const content = getMessageContent(msg);
    const messageType = content ? Object.keys(content).find(key => !['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'].includes(key)) : null;
    
    // Check if this is a forwarded status message that mentions the group
    let isForwardedStatus = false;
    
    const rawMsg = content || msg.message;
    if (rawMsg) {
      // Direct checks for known status mention message types
      isForwardedStatus = isForwardedStatus || !!rawMsg.groupStatusMentionMessage;
      isForwardedStatus = isForwardedStatus || 
        (rawMsg.protocolMessage && rawMsg.protocolMessage.type === 25); // STATUS_MENTION_MESSAGE
      
      // Check for forwarded newsletter info in various message types
      const ctx = rawMsg.extendedTextMessage?.contextInfo || rawMsg.contextInfo;
      if (ctx?.forwardedNewsletterMessageInfo) {
        isForwardedStatus = true;
      }
      
      // Check image/video captions for newsletter info
      if (rawMsg.imageMessage?.contextInfo?.forwardedNewsletterMessageInfo) {
        isForwardedStatus = true;
      }
      if (rawMsg.videoMessage?.contextInfo?.forwardedNewsletterMessageInfo) {
        isForwardedStatus = true;
      }
      
      // Generic forwarded checks
      if (ctx) {
        isForwardedStatus = isForwardedStatus || !!ctx.isForwarded;
        isForwardedStatus = isForwardedStatus || !!ctx.forwardingScore;
        isForwardedStatus = isForwardedStatus || !!ctx.quotedMessageTimestamp;
      }
    }
    
    if (!isForwardedStatus) return;
    
    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    
    if (senderIsAdmin || senderIsOwner) return;
    
    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    const action = (groupSettings.antigroupmentionAction || 'delete').toLowerCase();
    
    if (action === 'kick' && botIsAdmin) {
      try {
        if (!msg.key) throw new Error('No message key found');
        await sock.sendMessage(from, { delete: msg.key });
        // Mark as bot-initiated so protection doesn't re-add (prevents loop)
        _botKicked.add(sender);
        setTimeout(() => _botKicked.delete(sender), 5000);
        const antigroupKick = await groupAction(sock, from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: antigroupKick.ok
            ? `📌 Group tag spotted — user's gone.`
            : `📌 Group tag spotted — but I couldn't remove them (${antigroupKick.error || 'not allowed'}) — KAMI, check my admin status`,
          mentions: [sender]
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to kick for antigroupmention:', e);
        await sock.sendMessage(from, { 
          text: `⚠️ Couldn't delete that tag message: ${e.message}`,
          mentions: [sender]
        }, { quoted: msg });
      }
    } else if (action === 'warn' && botIsAdmin) {
      try {
        if (!msg.key) throw new Error('No message key found for delete');
        const deleteResult = await sock.sendMessage(from, { delete: msg.key });
        console.log('Delete result for status mention:', deleteResult);
        
        const warningData = database.addWarning(from, sender, 'Group mention (Anti-group mention)');
        const warnCount = warningData.count;
        const maxWarnings = config.maxWarnings || 3;
        
        if (warnCount >= maxWarnings) {
          // Mark as bot-initiated so protection doesn't re-add (prevents loop)
          _botKicked.add(sender);
          setTimeout(() => _botKicked.delete(sender), 5000);
          const antigroupWarnKick = await groupAction(sock, from, [sender], 'remove');
          if (antigroupWarnKick.ok) {
            await sock.sendMessage(from, {
              text: `🚫 *ANTI-GROUP TAG*\n\n${bold('REMOVED')} @${sender.split('@')[0]}\n\n_Reason: you tagged the whole group 3 times_\n\n_That was your last warning, shame._`,
              mentions: [sender]
            }, { quoted: msg });
            database.clearWarnings(from, sender);
          } else {
            // Honest: refused kicks resolve without throwing — warnings stay
            await sock.sendMessage(from, {
              text: `🚫 *ANTI-GROUP TAG*\n\n@${sender.split('@')[0]} hit the limit but I couldn't remove them (${antigroupWarnKick.error || 'not allowed'})\n\n_KAMI, check my admin status — warnings stay._`,
              mentions: [sender]
            }, { quoted: msg });
          }
        } else {
          const remaining = maxWarnings - warnCount;
          await sock.sendMessage(from, { 
            text: `🚫 *ANTI-GROUP TAG WARNING ${warnCount}/${maxWarnings}*\n\n@${sender.split('@')[0]} — stop tagging the whole group!\n\n_${remaining} more and you're out, boet._`,
            mentions: [sender]
          }, { quoted: msg });
        }
      } catch (e) {
        console.error('Failed to warn/delete for antigroupmention:', e);
        await sock.sendMessage(from, { 
          text: `⚠️ Anti-tag fired but the delete failed: ${e.message}`,
          mentions: [sender]
        }, { quoted: msg });
      }
    } else {
      try {
        if (!msg.key) throw new Error('No message key found');
        await sock.sendMessage(from, { delete: msg.key });
      } catch (e) {
        console.error('Failed to delete message for antigroupmention:', e);
        await sock.sendMessage(from, { 
          text: `⚠️ Couldn't delete that tag message: ${e.message}`,
          mentions: [sender]
        }, { quoted: msg });
      }
    }
  } catch (error) {
    console.error('Error in antigroupmention handler:', error);
  }
};


// Anti-call feature initializer
// WeakSet guard: 'open' can fire more than once per socket — without this the
// call listener stacks and every incoming call gets N rejects/blocks/messages.
const _antiCallSocks = new WeakSet();
const initializeAntiCall = (sock, isOwner) => {
  if (_antiCallSocks.has(sock)) return;
  _antiCallSocks.add(sock);
  sock.ev.on('call', async (calls) => {
    try {
      // Re-require per call: anticall/mode rewrite config.js + bust the
      // require cache, but this module's captured `config` reference would
      // keep serving the pre-toggle value until a restart.
      let cfg = config;
      try { cfg = require('./config'); } catch (e) { /* keep captured ref */ }
      if (!cfg.defaultGroupSettings.anticall) return;

      for (const call of calls) {
        if (call.status !== 'offer') continue;
        const caller = call.from;

        console.log('[ANTICALL] Call from:', caller);

        // Reject the call
        try { await sock.rejectCall(call.id, caller); } catch (e) {
          console.error('[ANTICALL] rejectCall failed:', e.message);
        }

        // Send message first (before block so it delivers)
        try {
          await sock.sendMessage(caller, {
            text: `🚫 _Eish, no calls in here — send a message instead shame._`
          });
        } catch (e) {
          console.error('[ANTICALL] message failed:', e.message);
        }

        // Block non-owners
        if (!isOwner(caller)) {
          try { await updateBlockStatusSafe(sock, caller, 'block'); } catch (e) {
            console.error('[ANTICALL] block failed:', e.message);
          }
        }
      }
    } catch (err) {
      console.error('[ANTICALL ERROR]', err);
    }
  });
};

module.exports = {
  handleMessage,
  handleGroupUpdate,
  handleAntilink,
  handleAntigroupmention,
  initializeAntiCall,
  isOwner,
  isAdmin,
  isBotAdmin,
  isMod,
  getGroupMetadata,
  findParticipant,
  _botDemoted,
  _botKicked,
  allowTempDm,
  isTempAllowed,
};






