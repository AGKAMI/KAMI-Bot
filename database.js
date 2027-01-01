/**
 * Simple JSON-based Database for Group Settings
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const { buildComparableIds } = require('./utils/jidHelper');

// Crew DB concurrency lock — one writer per group at a time
const _crewWriteLocks = new Map();
const _crewLock = (groupJid) => {
  if (!_crewWriteLocks.has(groupJid)) _crewWriteLocks.set(groupJid, { locked: false, queue: [] });
  return _crewWriteLocks.get(groupJid);
};
const _withCrewLock = async (groupJid, fn) => {
  const lock = _crewLock(groupJid);
  if (lock.locked) {
    await new Promise((resolve) => lock.queue.push(resolve));
  }
  lock.locked = true;
  try { return await fn(); } finally {
    lock.locked = false;
    const next = lock.queue.shift();
    if (next) next();
  }
};

// ── JID normalization helpers ──────────────────────────────────
// Canonical storage key: digits + @s.whatsapp.net (LID↔PN variants collapse to one key)
const _jidDigits = (jid) => String(jid || '').split(':')[0].split('@')[0].replace(/\D/g, '');
const _storageKey = (jid) => {
  const d = _jidDigits(jid);
  return d ? `${d}@s.whatsapp.net` : String(jid || '');
};
// Validate that a JID looks like a real WhatsApp JID
const validateJid = (jid) => {
  if (!jid || typeof jid !== 'string') return false;
  const s = jid.trim();
  if (!s.includes('@')) return false;
  const [, server] = s.split('@');
  const validServers = ['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid', 'c.us', 'g.us', 'broadcast', 'newsletter'];
  if (!validServers.includes(server)) return false;
  const digits = _jidDigits(s);
  return digits.length >= 7;
};

const DB_PATH = path.join(__dirname, 'database');
const GROUPS_DB = path.join(DB_PATH, 'groups.json');
const USERS_DB = path.join(DB_PATH, 'users.json');
const WARNINGS_DB = path.join(DB_PATH, 'warnings.json');
const MODS_DB = path.join(DB_PATH, 'mods.json');
const CREW_DB = path.join(DB_PATH, 'crew.json');
const GLOBAL_DB = path.join(DB_PATH, 'global.json');
const OWNER_PROMOTED_DB = path.join(DB_PATH, 'ownerPromotedAdmins.json');
const OWNER_ADDED_DB = path.join(DB_PATH, 'ownerAddedMembers.json');
const KICK_BANS_DB = path.join(DB_PATH, 'kickBans.json');
const AUDIT_DB = path.join(DB_PATH, 'audit.json');

// Initialize database directory
if (!fs.existsSync(DB_PATH)) {
  fs.mkdirSync(DB_PATH, { recursive: true });
}

// Initialize database files
const initDB = (filePath, defaultData = {}) => {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(defaultData, null, 2));
  }
};

initDB(GROUPS_DB, {});
initDB(USERS_DB, {});
initDB(WARNINGS_DB, {});
initDB(MODS_DB, { moderators: [] });
initDB(CREW_DB, { groups: {}, teamMap: {} });
initDB(GLOBAL_DB, { selfMode: false, approvedNumbers: [] });
initDB(OWNER_PROMOTED_DB, {});
initDB(OWNER_ADDED_DB, {});
initDB(KICK_BANS_DB, {});

// ── In-memory cache layer ────────────────────────────────────────
// All reads hit memory. Writes go to memory + debounced disk flush.
// Eliminates 9+ synchronous fs.readFileSync calls per message.
const _cache = new Map();
const _dirty = new Set(); // filePaths that need disk write
const FLUSH_INTERVAL_MS = 2000; // flush dirty files every 2 seconds

function _loadToCache(filePath) {
  if (_cache.has(filePath)) return _cache.get(filePath);
  let data;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    data = JSON.parse(raw);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // Existing file but unreadable/corrupt — stash a backup before falling
      // back to {} so the next flush can't silently overwrite the original.
      try {
        const bak = `${filePath}.corrupt-${Date.now()}.bak`;
        fs.copyFileSync(filePath, bak);
        console.error(`[DB] CORRUPT ${path.basename(filePath)} backed up to ${path.basename(bak)}: ${e.message}`);
      } catch (e2) {
        console.error(`[DB] ${path.basename(filePath)} unreadable and backup failed: ${e2.message}`);
      }
    }
    data = {};
  }
  _cache.set(filePath, data);
  return data;
}

// Atomic write: temp file + rename. A panel restart/OOM kill mid-write must
// never leave a truncated JSON on disk (that truncation is what fed the
// corrupt-read → {} → overwrite cascade above).
function _atomicWrite(filePath, dataStr) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, dataStr);
  fs.renameSync(tmp, filePath);
}

// Load all DBs into memory at startup
_loadToCache(GROUPS_DB);
_loadToCache(USERS_DB);
_loadToCache(WARNINGS_DB);
_loadToCache(MODS_DB);
_loadToCache(CREW_DB);
_loadToCache(GLOBAL_DB);
_loadToCache(OWNER_PROMOTED_DB);
_loadToCache(OWNER_ADDED_DB);
_loadToCache(AUDIT_DB);

// Periodic disk flush — write only dirty files
setInterval(() => {
  if (_dirty.size === 0) return;
  const toFlush = [..._dirty];
  _dirty.clear();
  for (const filePath of toFlush) {
    const data = _cache.get(filePath);
    if (data === undefined) continue;
    try {
      _atomicWrite(filePath, JSON.stringify(data, null, 2));
    } catch (e) {
      // Keep the path dirty so the next cycle retries instead of dropping the write
      _dirty.add(filePath);
      console.error(`[DB-FLUSH] Error writing ${path.basename(filePath)}: ${e.message}`);
    }
  }
}, FLUSH_INTERVAL_MS).unref(); // .unref() — never holds a short-lived process open (tests); the bot's own sockets keep the loop alive

// Read database — from memory cache
const readDB = (filePath) => {
  return _loadToCache(filePath);
};

// Write database — to memory + mark dirty for disk flush
const writeDB = (filePath, data) => {
  _cache.set(filePath, data);
  _dirty.add(filePath);
  return true;
};

// Flush all dirty files to disk (call on shutdown)
const flushAll = () => {
  for (const filePath of _dirty) {
    const data = _cache.get(filePath);
    if (data === undefined) continue;
    try {
      _atomicWrite(filePath, JSON.stringify(data, null, 2));
    } catch (e) {
      console.error(`[DB] flushAll FAILED: ${filePath}: ${e.message}`);
    }
  }
  _dirty.clear();
};

// Force-flush ONE db file to disk RIGHT NOW, bypassing the 2s debounce.
// Critical writes (crew rosters on accept/deny) use this — accept-time
// roster writes were silently lost across every process lifetime (audit
// trail proved accepts happened while the roster stayed empty), and a
// restart landing inside the debounce window eats them by design.
const flushDB = (filePath) => {
  const data = _cache.get(filePath);
  if (data === undefined) return false;
  try {
    _atomicWrite(filePath, JSON.stringify(data, null, 2));
    _dirty.delete(filePath);
    return true;
  } catch (e) {
    console.error(`[DB] flushDB FAILED: ${path.basename(filePath)}: ${e.message}`);
    return false;
  }
};

// Convenience: force-flush the crew DB (rosters, applicants, events)
const flushCrew = () => flushDB(CREW_DB);

// Force re-read from disk (for external edits)
const reloadDB = (filePath) => {
  _cache.delete(filePath);
  return _loadToCache(filePath);
};

// Group Settings
const getGroupSettings = (groupId) => {
  const groups = readDB(GROUPS_DB);
  if (!groups[groupId]) {
    groups[groupId] = { ...config.defaultGroupSettings };
    writeDB(GROUPS_DB, groups);
  }
  return { ...groups[groupId] };
};

const updateGroupSettings = (groupId, settings) => {
  const groups = readDB(GROUPS_DB);
  groups[groupId] = { ...groups[groupId], ...settings };
  return writeDB(GROUPS_DB, groups);
};

// User Data
const getUser = (userId) => {
  const users = readDB(USERS_DB);
  if (!users[userId]) {
    users[userId] = {
      registered: Date.now(),
      premium: false,
      banned: false
    };
    writeDB(USERS_DB, users);
  }
  return users[userId];
};

const updateUser = (userId, data) => {
  const users = readDB(USERS_DB);
  users[userId] = { ...users[userId], ...data };
  return writeDB(USERS_DB, users);
};

// Warnings System
const getWarnings = (groupId, userId) => {
  const warnings = readDB(WARNINGS_DB);
  const key = `${groupId}_${userId}`;
  return warnings[key] || { count: 0, warnings: [] };
};

const addWarning = (groupId, userId, reason, warnedBy = null) => {
  const warnings = readDB(WARNINGS_DB);
  const key = `${groupId}_${userId}`;
  
  if (!warnings[key]) {
    warnings[key] = { count: 0, warnings: [] };
  }
  
  warnings[key].count++;
  warnings[key].warnings.push({
    reason,
    date: Date.now(),
    warnedBy
  });
  
  writeDB(WARNINGS_DB, warnings);
  return warnings[key];
};

const removeWarning = (groupId, userId) => {
  const warnings = readDB(WARNINGS_DB);
  const key = `${groupId}_${userId}`;
  
  if (warnings[key] && warnings[key].count > 0) {
    warnings[key].count--;
    warnings[key].warnings.pop();
    writeDB(WARNINGS_DB, warnings);
    return true;
  }
  return false;
};

const clearWarnings = (groupId, userId) => {
  const warnings = readDB(WARNINGS_DB);
  const key = `${groupId}_${userId}`;
  delete warnings[key];
  return writeDB(WARNINGS_DB, warnings);
};

// Moderators System
const getModerators = () => {
  const mods = readDB(MODS_DB);
  return [...(mods.moderators || [])];
};

const addModerator = (userId) => {
  const mods = readDB(MODS_DB);
  if (!mods.moderators) mods.moderators = [];
  if (!mods.moderators.includes(userId)) {
    mods.moderators.push(userId);
    return writeDB(MODS_DB, mods);
  }
  return false;
};

const removeModerator = (userId) => {
  const mods = readDB(MODS_DB);
  if (mods.moderators) {
    mods.moderators = mods.moderators.filter(id => id !== userId);
    return writeDB(MODS_DB, mods);
  }
  return false;
};

const isModerator = (userId) => {
  const mods = getModerators();
  return mods.includes(userId);
};

// Global Settings
const getGlobalSettings = () => {
  return { ...readDB(GLOBAL_DB) };
};

const updateGlobalSettings = (settings) => {
  const current = readDB(GLOBAL_DB);
  const updated = { ...current, ...settings };
  return writeDB(GLOBAL_DB, updated);
};

// Approved Numbers (for DM blocker)
const getApprovedNumbers = () => {
  const settings = getGlobalSettings();
  return settings.approvedNumbers || [];
};

// Canonical phone form — digits only, local leading 0 → country code.
// Every approved-number comparison goes through this so format differences
// (083…, 083 388 2383, +27 83 388 2383, 27833882383) can't dodge the
// DM blocker or leave unmatchable entries behind.
const canonicalNumber = (input) => {
  let digits = String(input == null ? '' : input).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length >= 8) {
    digits = (config.defaultCountryCode || '27') + digits.slice(1);
  }
  return digits;
};

const addApprovedNumber = (number) => {
  const settings = getGlobalSettings();
  if (!settings.approvedNumbers) settings.approvedNumbers = [];
  const normalized = canonicalNumber(number);
  if (!normalized) return false;
  // Compare canonically so legacy entries stored as 083… don't double-add
  if (!settings.approvedNumbers.some(n => canonicalNumber(n) === normalized)) {
    settings.approvedNumbers.push(normalized);
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

const removeApprovedNumber = (number) => {
  const settings = getGlobalSettings();
  if (!settings.approvedNumbers) return false;
  const target = canonicalNumber(number);
  if (!target) return false;
  const before = settings.approvedNumbers.length;
  // Canonical match also cleans up legacy 083…-style entries
  settings.approvedNumbers = settings.approvedNumbers.filter(n => canonicalNumber(n) !== target);
  if (settings.approvedNumbers.length === before) return false; // nothing removed → report honestly
  return writeDB(GLOBAL_DB, settings);
};

const isApprovedNumber = (jid) => {
  const settings = getGlobalSettings();
  if (!settings.selfMode) return true; // Not in private mode, everyone allowed
  
  // Normalize JID (resolve @lid to phone number)
  const { normalizeJidWithLid } = require('./utils/jidHelper');
  const normalized = normalizeJidWithLid(jid);
  const number = (normalized || jid).replace(/@.*$/, '');
  const rawNumber = jid.replace(/@.*$/, '');
  
  const approved = (settings.approvedNumbers || []).map(canonicalNumber);
  // Owner is always approved (config.ownerNumber is often stored as 083…)
  const ownerNumbers = (config.ownerNumber || []).map(canonicalNumber);
  if (ownerNumbers.includes(canonicalNumber(number)) || ownerNumbers.includes(canonicalNumber(rawNumber))) return true;
  return approved.includes(canonicalNumber(number)) || approved.includes(canonicalNumber(rawNumber));
};

// ==================== Team Admin Approval ====================
// SEPARATE from the DM-blocker "approve" list. This grants SS team group admins
// DM access to ONLY .crew accept / .crew deny while applications are pending.
// The owner always counts as a team admin.

const getTeamAdmins = () => {
  const settings = getGlobalSettings();
  return settings.teamAdmins || [];
};

const addTeamAdmin = (number) => {
  const settings = getGlobalSettings();
  if (!settings.teamAdmins) settings.teamAdmins = [];
  const stripped = number.replace(/[\+\-\s]/g, '');
  const normalized = canonicalNumber(stripped) || stripped;
  // Compare canonically so legacy 083…-style entries don't double-add
  if (!settings.teamAdmins.some(n => (canonicalNumber(n) || n) === normalized)) {
    settings.teamAdmins.push(normalized);
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

const removeTeamAdmin = (number) => {
  const settings = getGlobalSettings();
  if (!settings.teamAdmins) return false;
  const stripped = number.replace(/[\+\-\s]/g, '');
  const normalized = canonicalNumber(stripped) || stripped;
  const before = settings.teamAdmins.length;
  settings.teamAdmins = settings.teamAdmins.filter(n => (canonicalNumber(n) || n) !== normalized);
  if (settings.teamAdmins.length === before) return false;
  return writeDB(GLOBAL_DB, settings);
};

const isTeamAdmin = (jid) => {
  if (!jid) return false;
  // Owner always counts — canonicalize like isApprovedNumber/buttonHelper.isOwnerJid
  // (raw digit equality never matched 083…-formatted config entries against
  // international jids, so the owner was denied by every team-admin gate).
  const fullNumber = (jid || '').split('@')[0];        // 1234567890:0
  const bareNumber = fullNumber.split(':')[0];           // 1234567890
  const canon = (n) => canonicalNumber(n) || String(n || '').replace(/\D/g, '');
  const targets = [canon(fullNumber), canon(bareNumber)];
  const ownerNumbers = (config.ownerNumber || []).map(canon);
  if (ownerNumbers.some(o => o && targets.includes(o))) return true;
  const admins = getTeamAdmins().map(canon);
  // Check both formats — teamAdmins may store with or without :device suffix,
  // and legacy entries may be raw (083…) while new ones are canonical (2783…)
  return admins.some(a => a && targets.includes(a));
};

// ==================== Crew Functions ====================

const getCrew = () => {
  const crew = readDB(CREW_DB);
  // A valid JSON file containing `null` (or another non-object value) is
  // still unusable as the crew store. Recover with an empty root instead
  // of letting every crew command crash while reading `.groups`.
  if (!crew || typeof crew !== 'object' || Array.isArray(crew)) {
    const recovered = { groups: {}, teamMap: {} };
    writeDB(CREW_DB, recovered);
    return recovered;
  }
  if (!crew.groups || typeof crew.groups !== 'object' || Array.isArray(crew.groups)) {
    crew.groups = {};
  }
  if (!crew.teamMap || typeof crew.teamMap !== 'object' || Array.isArray(crew.teamMap)) {
    crew.teamMap = {};
  }
  return crew;
};

const updateCrew = (data) => writeDB(CREW_DB, data);

// Get team data for a specific group
// `create=true` (internal only) materializes a real team entry; plain lookups
// no longer pollute crew.json with phantom groups for non-crew chats.
const getTeam = (groupJid, create = false) => {
  const crew = getCrew();
  if (!crew.groups) crew.groups = {};
  if (!crew.groups[groupJid]) {
    if (!create) return null;
    crew.groups[groupJid] = { members: {}, events: {}, applicants: {} };
  }
  return crew.groups[groupJid];
};

// Update team data for a specific group
const updateTeam = (groupJid, data) => {
  const crew = getCrew();
  if (!crew.groups) crew.groups = {};
  if (!crew.groups[groupJid]) {
    crew.groups[groupJid] = { members: {}, events: {}, applicants: {} };
  }
  // Deep-merge: nested objects (members, events, applicants, processedApps)
  // are merged key-by-key instead of replaced wholesale, so a partial write
  // (e.g. { members: null } or { roles: [...] }) can't wipe sibling data.
  const existing = crew.groups[groupJid];
  const merged = { ...existing };
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && existing[k] && typeof existing[k] === 'object' && !Array.isArray(existing[k])) {
      merged[k] = { ...existing[k], ...v };
    } else {
      merged[k] = v;
    }
  }
  crew.groups[groupJid] = merged;
  return writeDB(CREW_DB, crew);
};

// Add member to a specific group's roster
// Uses canonical storage key so LID↔PN variants of the same person collapse
// to one entry. Returns { ok, existing, key } so callers can detect dupes.
const addCrewMember = (groupJid, memberJid, data) => {
  if (!validateJid(memberJid)) {
    throw new Error(`Invalid JID for crew member: ${memberJid}`);
  }
  const team = getTeam(groupJid, true);
  if (!team.members) team.members = {};
  const key = _storageKey(memberJid);
  const existing = team.members[key];
  if (existing) {
    // Duplicate — don't silently overwrite; return what's already there
    return { ok: false, existing, key, error: 'already_in_crew' };
  }
  team.members[key] = {
    role: data.role || 'member',
    joined: data.joined || Date.now(),
    addedBy: data.addedBy || '',
    originalJid: memberJid,
    ...data
  };
  return { ok: true, key, result: updateTeam(groupJid, team) };
};

// Remove member from a specific group's roster
// Variant-aware: removes by any comparable JID form (PN, LID, device suffix).
const removeCrewMember = (groupJid, memberJid) => {
  const team = getTeam(groupJid);
  if (!team || !team.members) return false;
  const targetKey = _storageKey(memberJid);
  const variants = buildComparableIds(memberJid).map(_storageKey);
  let removedKey = null;
  // Try exact storage key first, then all comparable variants
  for (const k of [targetKey, ...variants]) {
    if (team.members[k]) {
      removedKey = k;
      delete team.members[k];
      break;
    }
  }
  if (!removedKey) return false;
  return updateTeam(groupJid, team);
};

// Update fields on an existing crew member (variant-aware)
const updateCrewMember = (groupJid, memberJid, data) => {
  const team = getTeam(groupJid);
  if (!team || !team.members) return false;
  const targetKey = _storageKey(memberJid);
  const variants = buildComparableIds(memberJid).map(_storageKey);
  let foundKey = null;
  for (const k of [targetKey, ...variants]) {
    if (team.members[k]) {
      foundKey = k;
      break;
    }
  }
  if (!foundKey) return false;
  Object.assign(team.members[foundKey], data);
  return updateTeam(groupJid, team);
};

// Get member from a specific group (exact key match)
const getCrewMember = (groupJid, memberJid) => {
  const team = getTeam(groupJid);
  if (!team || !team.members) return null;
  return team.members[_storageKey(memberJid)] || null;
};

// Get member from a specific group, trying all comparable JID variants
const getCrewMemberAnyVariant = (groupJid, memberJid) => {
  const team = getTeam(groupJid);
  if (!team || !team.members) return null;
  const targetKey = _storageKey(memberJid);
  const variants = buildComparableIds(memberJid).map(_storageKey);
  for (const k of [targetKey, ...variants]) {
    if (team.members[k]) return team.members[k];
  }
  return null;
};

// Get all members in a specific group (returns copy to prevent cache mutation)
const getCrewMembers = (groupJid) => {
  const team = getTeam(groupJid);
  return team ? { ...team.members } : {};
};

// Add event to a specific group
// Known fields are written explicitly, then `data` is spread so richer
// records (v2 event cards: host, cpmId, server, carType, expiresAt…)
// survive the write. The old whitelist silently dropped everything else —
// it was already eating event.js's `createdAt` today.
const addCrewEvent = (groupJid, eventId, data) => {
  // create=true — a group with no crew record yet returned null here and the
  // very next line threw `Cannot read properties of null (reading 'events')`,
  // which killed the first !event ever created in a fresh group.
  const team = getTeam(groupJid, true);
  if (!team.events) team.events = {};
  team.events[eventId] = {
    name: data.name,
    time: data.time,
    createdBy: data.createdBy,
    attendees: data.attendees || [],
    status: data.status || 'upcoming',
    results: data.results ?? null,
    created: data.created ?? Date.now(),
    ...data,
  };
  return updateTeam(groupJid, team);
};

// Get one event by id (null when absent)
const getCrewEvent = (groupJid, eventId) => {
  const team = getTeam(groupJid);
  return team?.events?.[eventId] || null;
};

// Get events for a specific group — with a lazy expiry sweep: upcoming
// events whose window passed (expiresAt = created + 48h, only set when
// the host gave a time) or whose END time passed (endAt — covers timed
// meets after hours and timeless "now-now (2h)" wizard events) flip to
// 'completed'. Records WITHOUT expiresAt AND endAt (legacy v1 events)
// are never touched — they die via result/remove like before.
// result-logged events keep their own status — the sweep only reads
// 'upcoming'.
const getCrewEvents = (groupJid) => {
  const team = getTeam(groupJid);
  if (!team) return {};
  const events = team.events || {};
  const now = Date.now();
  let flipped = false;
  for (const evt of Object.values(events)) {
    if (evt.status !== 'upcoming') continue;
    if ((evt.expiresAt && now > evt.expiresAt) || (evt.endAt && now > evt.endAt)) {
      evt.status = 'completed';
      flipped = true;
    }
  }
  if (flipped) updateTeam(groupJid, team);
  return team.events;
};

// Remove event from a specific group
const removeCrewEvent = (groupJid, eventId) => {
  const team = getTeam(groupJid);
  if (!team.events || !team.events[eventId]) return false;
  delete team.events[eventId];
  return updateTeam(groupJid, team);
};

// Add applicant to a specific group (keyed by short unique UID)
// Variant-aware: rejects if the same person already has a pending app.
const addApplicant = (groupJid, applicantJid, data) => {
  if (!validateJid(applicantJid)) {
    throw new Error(`Invalid applicant JID: ${applicantJid}`);
  }
  const team = getTeam(groupJid, true);
  if (!team.applicants) team.applicants = {};
  const uid = data.appUid || generateAppUid();
  // Duplicate check: same person with pending app already exists?
  const inputVariants = buildComparableIds(applicantJid).map(_storageKey);
  const existingDup = Object.values(team.applicants).find(
    (a) => a.status === 'pending' && buildComparableIds(a.jid).map(_storageKey).some(v => inputVariants.includes(v))
  );
  if (existingDup) {
    return { ok: false, existing: existingDup, error: 'duplicate_pending' };
  }
  team.applicants[uid] = {
    jid: _storageKey(applicantJid),
    originalJid: applicantJid,
    groupJid,
    team: data.team,
    answers: data.answers,
    appliedAt: Date.now(),
    status: 'pending',
    appUid: uid
  };
  updateTeam(groupJid, team);
  return { ok: true, app: team.applicants[uid], uid };
};

// Generate a short unique application ID (e.g. SS-4FK2X)
const generateAppUid = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 confusion
  let uid;
  let attempts = 0;
  const maxAttempts = 1000;
  do {
    uid = 'SS-' + Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    attempts++;
    if (attempts > maxAttempts) throw new Error('Unable to generate unique App ID after 1000 attempts');
  } while (getApplicantByUid(uid));
  return uid;
};

// Look up an application by UID across all teams
const getApplicantByUid = (uid) => {
  const crew = getCrew();
  const key = uid.toUpperCase();
  for (const [groupJid, team] of Object.entries(crew.groups || {})) {
    if (team.applicants && team.applicants[key]) return { ...team.applicants[key] };
  }
  return null;
};

// Get applicants for a specific group (returns copy)
const getApplicants = (groupJid) => {
  const team = getTeam(groupJid);
  return team ? { ...team.applicants } : {};
};

// Remove applicant by key within a group
const removeApplicant = (groupJid, applicantKey) => {
  // Some call sites (accept.js race guard, applyInteractive orphan cleanup)
  // historically passed a team abbreviation ('KSSPS') instead of the group
  // jid — that used to create a phantom crew group via getTeam and the real
  // applicant was never removed. Resolve by UID across teams when the first
  // arg isn't a jid so the removal still lands.
  if (!groupJid || !String(groupJid).includes('@')) {
    const crew = getCrew();
    const key = String(applicantKey || '').toUpperCase();
    for (const [gid, team] of Object.entries(crew.groups || {})) {
      if (team.applicants && team.applicants[key]) {
        delete team.applicants[key];
        return updateTeam(gid, team);
      }
    }
    return false;
  }
  const team = getTeam(groupJid);
  if (!team.applicants || !team.applicants[applicantKey]) return false;
  delete team.applicants[applicantKey];
  return updateTeam(groupJid, team);
};

// Track a processed (accepted/denied) application so we can tell admins what happened
const trackProcessedApp = (groupJid, appUid, data) => {
  const team = getTeam(groupJid, true);
  if (!team.processedApps) team.processedApps = {};
  // Don't overwrite an existing processed record — preserves audit history
  if (team.processedApps[appUid]) {
    return { ok: false, existing: team.processedApps[appUid], error: 'already_processed' };
  }
  team.processedApps[appUid] = {
    action: data.action,       // 'accepted' or 'denied'
    admin: data.admin,         // JID of admin who processed it
    adminName: data.adminName || null, // display name (pushName) — shown instead of raw jid
    role: data.role || null,   // role assigned (accept only)
    reason: data.reason || null, // reason (deny only)
    processedAt: Date.now(),
    applicantJid: data.applicantJid,
    applicantName: data.applicantName || null,
    team: data.team,
  };
  return { ok: true, result: updateTeam(groupJid, team) };
};

// Look up a processed application by UID across all groups
const getProcessedApp = (uid) => {
  const crew = getCrew();
  const key = uid.toUpperCase();
  for (const [groupJid, team] of Object.entries(crew.groups || {})) {
    if (team.processedApps && team.processedApps[key]) {
      return { ...team.processedApps[key], groupJid };
    }
  }
  return null;
};

// Remove a processed application record — used to clear stale entries
// (e.g. an accept that wrote processedApps but never added the person to
// the group, so a manual re-accept can proceed).
const removeProcessedApp = (groupJid, uid) => {
  const key = String(uid || '').toUpperCase();
  if (!key) return false;
  // If we know the exact group, use it directly
  if (groupJid) {
    const team = getTeam(groupJid);
    if (team && team.processedApps && team.processedApps[key]) {
      delete team.processedApps[key];
      return updateTeam(groupJid, team);
    }
    return false;
  }
  // Otherwise scan all groups to find and remove it
  const crew = getCrew();
  for (const [gid, team] of Object.entries(crew.groups || {})) {
    if (team.processedApps && team.processedApps[key]) {
      delete team.processedApps[key];
      return updateTeam(gid, team);
    }
  }
  return false;
};

// Remove pending applications older than maxAgeMs (default 7 days)
// Returns list of expired apps for notification
const expireOldPendingApps = (maxAgeMs = 7 * 24 * 60 * 60 * 1000) => {
  const crew = getCrew();
  const now = Date.now();
  const expired = [];
  for (const [groupJid, team] of Object.entries(crew.groups || {})) {
    if (!team.applicants) continue;
    for (const [uid, app] of Object.entries(team.applicants)) {
      if (app.status === 'pending' && (now - app.appliedAt) > maxAgeMs) {
        expired.push({ ...app, groupJid, appUid: uid });
        delete team.applicants[uid];
        // Track as expired-processed
        if (!team.processedApps) team.processedApps = {};
        team.processedApps[uid] = {
          action: 'expired',
          admin: 'system',
          processedAt: now,
          applicantJid: app.jid,
          team: app.team,
        };
      }
    }
  }
  if (expired.length > 0) {
    writeDB(CREW_DB, crew);
    flushCrew();
  }
  return expired;
};

// Does this user have any pending application anywhere?
// Used to exempt applicants from the DM blocker during the application window.
const hasPendingApplication = (jid) => {
  const crew = getCrew();
  if (!jid) return false;
  const inputVariants = buildComparableIds(jid);
  for (const team of Object.values(crew.groups || {})) {
    if (!team.applicants) continue;
    for (const app of Object.values(team.applicants)) {
      if (app.status === 'pending') {
        const appVariants = buildComparableIds(app.jid);
        if (appVariants.some(v => inputVariants.includes(v))) {
          return true;
        }
      }
    }
  }
  return false;
};

// Get all teams overview
const getAllTeams = () => {
  const crew = getCrew();
  return crew.groups ? { ...crew.groups } : {};
};

// ── Cross-team member lookup ───────────────────────────────────

// Find which team(s) a member belongs to (variant-aware)
const getMemberTeams = (memberJid) => {
  const crew = getCrew();
  const targetKey = _storageKey(memberJid);
  const variants = buildComparableIds(memberJid).map(_storageKey);
  const keys = new Set([targetKey, ...variants]);
  const teams = [];
  for (const [groupJid, team] of Object.entries(crew.groups || {})) {
    if (!team.members) continue;
    for (const storedKey of Object.keys(team.members)) {
      if (keys.has(storedKey)) {
        teams.push({ groupJid, memberKey: storedKey });
        break;
      }
    }
  }
  return teams;
};

// Check if a person is in any crew team (variant-aware)
const isInCrewAnywhere = (memberJid) => {
  return getMemberTeams(memberJid).length > 0;
};

// Find a member's entry across all teams (variant-aware)
const findMemberAcrossTeams = (memberJid) => {
  const teams = getMemberTeams(memberJid);
  if (teams.length === 0) return null;
  const first = teams[0];
  const team = getTeam(first.groupJid);
  return { ...team.members[first.memberKey], groupJid: first.groupJid, memberKey: first.memberKey };
};

// ==================== Team Mapping Functions ====================

// Set team abbreviation mapping: "SSRS" → group JID
const setTeamMap = (abbrev, groupJid, teamName) => {
  const crew = getCrew();
  if (!crew.teamMap) crew.teamMap = {};
  crew.teamMap[abbrev.toUpperCase()] = {
    jid: groupJid,
    name: teamName || abbrev.toUpperCase()
  };
  return writeDB(CREW_DB, crew);
};

// Remove team abbreviation mapping
const removeTeamMap = (abbrev) => {
  const crew = getCrew();
  if (!crew.teamMap || !crew.teamMap[abbrev.toUpperCase()]) return false;
  delete crew.teamMap[abbrev.toUpperCase()];
  return writeDB(CREW_DB, crew);
};

// Get team map (all abbreviations)
const getTeamMap = () => {
  const crew = getCrew();
  return crew.teamMap || {};
};

// Resolve abbreviation to group JID
const resolveTeam = (abbrev) => {
  const crew = getCrew();
  const upper = abbrev.toUpperCase();
  
  // Direct match
  if (crew.teamMap?.[upper]) {
    return { jid: crew.teamMap[upper].jid, name: crew.teamMap[upper].name };
  }
  
  // Case-insensitive search
  for (const [key, val] of Object.entries(crew.teamMap || {})) {
    if (key.toLowerCase() === abbrev.toLowerCase()) {
      return { jid: val.jid, name: val.name };
    }
  }
  
  return null;
};

// Resolve abbreviation to group JID — checks teamMap first, falls back to config.crewTeams
const resolveTeamWithConfig = (abbrev) => {
  const upper = abbrev.toUpperCase();

  // config.crewTeams is the source of truth for built-in teams — a swapped
  // runtime teamMap entry must never win over it (a swapped KSSPS/KSSMP pair
  // routed KSSMP applicants into the Private Security group and DM'd them
  // the wrong invite)
  try {
    const config = require('./config');
    if (config.crewTeams?.[upper]) {
      return { jid: config.crewTeams[upper].jid, name: config.crewTeams[upper].name };
    }
  } catch (e) {}

  // Custom teams mapped at runtime (!crew setteam)
  const fromMap = resolveTeam(upper);
  if (fromMap) return fromMap;

  return null;
};

// ==================== Pending Application Checks ====================

// Check if a specific team has pending applications
const hasPendingApplicationsForTeam = (groupJid) => {
  const team = getTeam(groupJid);
  if (!team || !team.applicants) return false;
  return Object.values(team.applicants).some(a => a.status === 'pending');
};

// Track which teams each team admin belongs to (auto-populated on startup)
const addTeamAdminTeam = (adminNumber, teamKey) => {
  const settings = getGlobalSettings();
  if (!settings.teamAdminTeams) settings.teamAdminTeams = {};
  if (!settings.teamAdminTeams[adminNumber]) settings.teamAdminTeams[adminNumber] = [];
  if (!settings.teamAdminTeams[adminNumber].includes(teamKey)) {
    settings.teamAdminTeams[adminNumber].push(teamKey);
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

const removeTeamAdminTeam = (adminNumber, teamKey) => {
  const settings = getGlobalSettings();
  if (!settings.teamAdminTeams?.[adminNumber]) return false;
  const before = settings.teamAdminTeams[adminNumber].length;
  settings.teamAdminTeams[adminNumber] = settings.teamAdminTeams[adminNumber].filter(t => t !== teamKey);
  const removed = settings.teamAdminTeams[adminNumber].length < before;
  if (settings.teamAdminTeams[adminNumber].length === 0) {
    delete settings.teamAdminTeams[adminNumber];
  }
  // Must test `removed`, not the post-delete length: after the delete above,
  // `settings.teamAdminTeams[adminNumber]?.length` is undefined → the old
  // check never fired, the delete never persisted, and the removed admin's
  // team mapping resurrected on the next restart.
  if (removed) {
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

// Check if any team this person admins has pending applications
const hasPendingApplicationsForAnyTeam = (adminJid) => {
  const settings = getGlobalSettings();
  const adminNumber = (adminJid || '').replace(/@.*$/, '');
  const teamAdminTeams = settings.teamAdminTeams || {};
  // Keys may be stored raw or canonical, and the incoming jid may be either —
  // check every form so a format mismatch can't hide pending applications.
  const lookupKeys = [...new Set([adminNumber, canonicalNumber(adminNumber)].filter(Boolean))];
  const teams = [...new Set(lookupKeys.flatMap(k => teamAdminTeams[k] || []))];
  
  for (const teamKey of teams) {
    // Check both config.crewTeams and teamMap
    let teamJid = null;
    if (config.crewTeams?.[teamKey]?.jid) {
      teamJid = config.crewTeams[teamKey].jid;
    } else {
      const crew = getCrew();
      if (crew.teamMap?.[teamKey]?.jid) {
        teamJid = crew.teamMap[teamKey].jid;
      }
    }
    if (teamJid && hasPendingApplicationsForTeam(teamJid)) {
      return true;
    }
  }
  
  // Fallback: if no team mapping exists, check ALL teams
  // (handles edge case where mapping wasn't populated yet)
  if (teams.length === 0) {
    try {
      for (const [key, info] of Object.entries(config.crewTeams || {})) {
        if (hasPendingApplicationsForTeam(info.jid)) return true;
      }
    } catch (e) {}
    const crew = getCrew();
    for (const [groupJid, teamData] of Object.entries(crew.groups || {})) {
      if (hasPendingApplicationsForTeam(groupJid)) return true;
    }
  }
  
  return false;
};

// ==================== Auto-Unblock Tracking ====================

// Track team admins who were auto-unblocked due to pending applications
const getAutoUnblockedTeamAdmins = () => {
  const settings = getGlobalSettings();
  return settings.autoUnblockedTeamAdmins || [];
};

const addAutoUnblockedTeamAdmin = (jid) => {
  const settings = getGlobalSettings();
  if (!settings.autoUnblockedTeamAdmins) settings.autoUnblockedTeamAdmins = [];
  const number = (jid || '').replace(/@.*$/, '');
  if (!settings.autoUnblockedTeamAdmins.includes(number)) {
    settings.autoUnblockedTeamAdmins.push(number);
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

const removeAutoUnblockedTeamAdmin = (jid) => {
  const settings = getGlobalSettings();
  if (!settings.autoUnblockedTeamAdmins) return false;
  const number = (jid || '').replace(/@.*$/, '');
  const before = settings.autoUnblockedTeamAdmins.length;
  settings.autoUnblockedTeamAdmins = settings.autoUnblockedTeamAdmins.filter(n => n !== number);
  if (settings.autoUnblockedTeamAdmins.length < before) {
    return writeDB(GLOBAL_DB, settings);
  }
  return false;
};

const isAutoUnblockedTeamAdmin = (jid) => {
  const autoUnblocked = getAutoUnblockedTeamAdmins();
  const number = (jid || '').replace(/@.*$/, '');
  return autoUnblocked.includes(number);
};

// ==================== Auto-Detect Team Admins ====================

// Auto-detect team admins from WhatsApp group metadata
// Called on startup and when group metadata changes
const syncTeamAdminsFromGroup = (groupJid, participants) => {
  if (!participants || !Array.isArray(participants)) return [];
  
  const added = [];
  for (const p of participants) {
    const jid = p.id || p.jid;
    if (!jid) continue;
    if (p.admin === 'admin' || p.admin === 'superadmin') {
      const number = jid.replace(/@.*$/, '');
      const result = addTeamAdmin(number);
      if (result) added.push(number);
    }
  }
  return added;
};

// Prune teamAdmins — remove anyone who is no longer a WhatsApp admin in ANY crew group
const pruneTeamAdmins = (currentAdminsByGroup) => {
  const settings = getGlobalSettings();
  if (!settings.teamAdmins) return 0;
  
  // Build set of all current WhatsApp admins across all crew groups
  const allCurrentAdmins = new Set();
  for (const admins of Object.values(currentAdminsByGroup)) {
    for (const adminJid of admins) {
      const number = adminJid.replace(/@.*$/, '');
      allCurrentAdmins.add(number);
    }
  }
  
  // Also always keep owner numbers (canonicalized to match the filter below)
  const ownerNumbers = (config.ownerNumber || []).map(n => canonicalNumber(n) || n.replace(/[\+\-\s]/g, ''));
  for (const num of ownerNumbers) {
    allCurrentAdmins.add(num);
  }
  
  const before = settings.teamAdmins.length;
  // Compare canonically: stored entries may be legacy 083… while the live
  // admin jids are international 2783… — raw Set.has would prune real admins.
  settings.teamAdmins = settings.teamAdmins.filter(n => {
    const c = canonicalNumber(n) || n;
    return allCurrentAdmins.has(c) || allCurrentAdmins.has(n);
  });
  if (settings.teamAdmins.length < before) {
    writeDB(GLOBAL_DB, settings);
    return before - settings.teamAdmins.length;
  }
  return 0;
};

// Get custom roles for a group (ordered by hierarchy)
const getCustomRoles = (groupJid) => {
  // 1. Check config.crewTeams for team-specific ranks (keyed by teamKey)
  const configTeams = require('./config').crewTeams || {};
  for (const [key, info] of Object.entries(configTeams)) {
    if (info.jid === groupJid && info.ranks && info.ranks.length > 0) {
      return info.ranks;
    }
  }

  // 2. Fall back to teamMap roles
  const team = getTeam(groupJid);
  if (team?.roles && team.roles.length > 0) {
    return team.roles;
  }

  // 3. Default fallback
  return ['member', 'officer', 'co-leader', 'leader'];
};

// Set custom roles for a group
const setCustomRoles = (groupJid, roles) => {
  const team = getTeam(groupJid);
  team.roles = roles;
  return updateTeam(groupJid, team);
};

// ── Owner-Promoted Admin Protection ──────────────────────────
// Structure: { "groupJid": { "adminJid": { promotedBy, demoteAttempts, date } } }

const getOwnerPromotedAdmins = (groupJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  return data[groupJid] || {};
};

const addOwnerPromotedAdmin = (groupJid, adminJid, ownerJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  if (!data[groupJid]) data[groupJid] = {};
  data[groupJid][adminJid] = {
    promotedBy: ownerJid,
    demoteAttempts: 0,
    date: Date.now(),
  };
  return writeDB(OWNER_PROMOTED_DB, data);
};

const isOwnerPromotedAdmin = (groupJid, adminJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  const group = data[groupJid];
  if (!group) return false;
  const num = _normalizeJid(adminJid);
  return Object.keys(group).some(k => _normalizeJid(k) === num);
};

const getOwnerPromotedAdmin = (groupJid, adminJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  const group = data[groupJid];
  if (!group) return null;
  const num = _normalizeJid(adminJid);
  for (const [key, val] of Object.entries(group)) {
    if (_normalizeJid(key) === num) return val;
  }
  return null;
};

const incrementDemoteAttempts = (groupJid, adminJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  const group = data[groupJid];
  if (!group) return 0;
  const num = _normalizeJid(adminJid);
  for (const [key, val] of Object.entries(group)) {
    if (_normalizeJid(key) === num) {
      val.demoteAttempts = (val.demoteAttempts || 0) + 1;
      writeDB(OWNER_PROMOTED_DB, data);
      return val.demoteAttempts;
    }
  }
  return 0;
};

const removeOwnerPromotedAdmin = (groupJid, adminJid) => {
  const data = readDB(OWNER_PROMOTED_DB);
  if (data[groupJid]) {
    const num = _normalizeJid(adminJid);
    for (const key of Object.keys(data[groupJid])) {
      if (_normalizeJid(key) === num) {
        delete data[groupJid][key];
      }
    }
    if (Object.keys(data[groupJid]).length === 0) {
      delete data[groupJid];
    }
    writeDB(OWNER_PROMOTED_DB, data);
  }
};

// ── Owner-Added Member Protection ───────────────────────────
// Tracks anyone added by the owner (via .crew accept, .crew add, .promote)
// Structure: { "groupJid": { "memberJid": { addedBy, date } } }

// Normalize JID to phone number for comparison (handles 12345:12@, 12345@, 12345@lid)
const _normalizeJid = (jid) => {
  if (!jid) return '';
  return jid.split(':')[0].split('@')[0].replace(/\D/g, '');
};

const isOwnerAddedMember = (groupJid, memberJid) => {
  const data = readDB(OWNER_ADDED_DB);
  const group = data[groupJid];
  if (!group) return false;
  const num = _normalizeJid(memberJid);
  return Object.keys(group).some(k => _normalizeJid(k) === num);
};

const addOwnerAddedMember = (groupJid, memberJid, ownerJid) => {
  const data = readDB(OWNER_ADDED_DB);
  if (!data[groupJid]) data[groupJid] = {};
  data[groupJid][memberJid] = {
    addedBy: ownerJid,
    date: Date.now(),
  };
  return writeDB(OWNER_ADDED_DB, data);
};

const removeOwnerAddedMember = (groupJid, memberJid) => {
  const data = readDB(OWNER_ADDED_DB);
  if (data[groupJid]) {
    const num = _normalizeJid(memberJid);
    for (const key of Object.keys(data[groupJid])) {
      if (_normalizeJid(key) === num) {
        delete data[groupJid][key];
      }
    }
    if (Object.keys(data[groupJid]).length === 0) {
      delete data[groupJid];
    }
    writeDB(OWNER_ADDED_DB, data);
  }
};

// ── Combined protection check ───────────────────────────────
const isOwnerProtected = (groupJid, memberJid) => {
  return isOwnerPromotedAdmin(groupJid, memberJid) || isOwnerAddedMember(groupJid, memberJid);
};

// ── Kick attempts tracking (two-strike system) ──────────────
// Counts failed kick attempts against protected members.
// Works on both protection DBs (owner-promoted admins + owner-added members).

const _findProtectionEntry = (groupJid, memberJid, dbName) => {
  const data = readDB(dbName);
  const group = data[groupJid];
  if (!group) return null;
  const num = _normalizeJid(memberJid);
  for (const [key, val] of Object.entries(group)) {
    if (_normalizeJid(key) === num) return { data, key, val };
  }
  return null;
};

const _kickActorKey = (actorJid) => _normalizeJid(actorJid) || 'unknown';

const getKickAttempts = (groupJid, memberJid, actorJid = null) => {
  const entry = _findProtectionEntry(groupJid, memberJid, OWNER_PROMOTED_DB)
    || _findProtectionEntry(groupJid, memberJid, OWNER_ADDED_DB);
  if (!entry) return 0;
  return actorJid
    ? (entry.val.kickAttemptsByActor?.[_kickActorKey(actorJid)] || 0)
    : (entry.val.kickAttempts || 0);
};

const incrementKickAttempts = (groupJid, memberJid, actorJid = null) => {
  let entry = _findProtectionEntry(groupJid, memberJid, OWNER_PROMOTED_DB);
  let dbName = OWNER_PROMOTED_DB;
  if (!entry) {
    entry = _findProtectionEntry(groupJid, memberJid, OWNER_ADDED_DB);
    dbName = OWNER_ADDED_DB;
  }
  if (!entry) return 0;
  if (actorJid) {
    const actorKey = _kickActorKey(actorJid);
    if (!entry.val.kickAttemptsByActor) entry.val.kickAttemptsByActor = {};
    entry.val.kickAttemptsByActor[actorKey] = (entry.val.kickAttemptsByActor[actorKey] || 0) + 1;
    writeDB(dbName, entry.data);
    return entry.val.kickAttemptsByActor[actorKey];
  }
  entry.val.kickAttempts = (entry.val.kickAttempts || 0) + 1;
  writeDB(dbName, entry.data);
  return entry.val.kickAttempts;
};

const resetKickAttempts = (groupJid, memberJid, actorJid = null) => {
  for (const dbName of [OWNER_PROMOTED_DB, OWNER_ADDED_DB]) {
    const entry = _findProtectionEntry(groupJid, memberJid, dbName);
    if (entry) {
      if (actorJid) {
        if (entry.val.kickAttemptsByActor) delete entry.val.kickAttemptsByActor[_kickActorKey(actorJid)];
      } else {
        entry.val.kickAttempts = 0;
        entry.val.kickAttemptsByActor = {};
      }
      writeDB(dbName, entry.data);
    }
  }
};

// ── Kick bans (owner-kicked members — only owner may re-add) ──
// Recorded when the owner kicks via !kick. Anyone else re-adding them
// (re-add button, !add, native WhatsApp add, invite join) gets them
// kicked straight back out; only the owner can bring them back.
const isBanned = (groupJid, memberJid) => {
  const data = readDB(KICK_BANS_DB);
  const group = data[groupJid];
  if (!group) return false;
  const num = _normalizeJid(memberJid);
  return Object.keys(group).some(k => _normalizeJid(k) === num);
};

const banMember = (groupJid, memberJid, byJid) => {
  const data = readDB(KICK_BANS_DB);
  if (!data[groupJid]) data[groupJid] = {};
  data[groupJid][memberJid] = { by: byJid, at: Date.now() };
  return writeDB(KICK_BANS_DB, data);
};

const unbanMember = (groupJid, memberJid) => {
  const data = readDB(KICK_BANS_DB);
  if (data[groupJid]) {
    const num = _normalizeJid(memberJid);
    for (const key of Object.keys(data[groupJid])) {
      if (_normalizeJid(key) === num) {
        delete data[groupJid][key];
      }
    }
    if (Object.keys(data[groupJid]).length === 0) {
      delete data[groupJid];
    }
    writeDB(KICK_BANS_DB, data);
  }
};

// ── Audit Log ─────────────────────────────────────────────────
// Tracks every command execution, protection event, and admin action.
// Structure: { entries: [...], capped at 500 most recent }

const AUDIT_MAX = 500;

const _readAudit = () => {
  let audit = _cache.get(AUDIT_DB);
  if (!audit || !Array.isArray(audit.entries)) {
    try {
      audit = JSON.parse(fs.readFileSync(AUDIT_DB, 'utf8'));
    } catch {
      audit = { entries: [] };
    }
    if (!Array.isArray(audit.entries)) audit.entries = [];
    _cache.set(AUDIT_DB, audit);
  }
  return audit;
};

const _writeAudit = (data) => {
  // Keep only the last AUDIT_MAX entries
  if (data.entries.length > AUDIT_MAX) {
    data.entries = data.entries.slice(-AUDIT_MAX);
  }
  return writeDB(AUDIT_DB, data);
};

// Log a command execution
const logCommand = (data) => {
  const audit = _readAudit();
  audit.entries.push({
    type: 'command',
    command: data.command,
    args: data.args || '',
    user: data.user,
    userName: data.userName || null,
    group: data.group || null,
    isOwner: data.isOwner || false,
    isAdmin: data.isAdmin || false,
    success: data.success !== false,
    error: data.error || null,
    timestamp: Date.now(),
  });
  return _writeAudit(audit);
};

// Log a protection event (kick/demote attempt on protected member)
const logProtection = (data) => {
  const audit = _readAudit();
  audit.entries.push({
    type: 'protection',
    action: data.action,        // 'kick' or 'demote'
    target: data.target,        // JID of protected member
    targetName: data.targetName || null,
    triggeredBy: data.triggeredBy, // JID of who tried it
    triggerName: data.triggerName || null,
    group: data.group,
    result: data.result,        // 're-added', 're-promoted', 'blocked'
    timestamp: Date.now(),
  });
  return _writeAudit(audit);
};

// Log an admin action (accept/deny/cancel/reroll)
const logAdminAction = (data) => {
  const audit = _readAudit();
  audit.entries.push({
    type: 'admin_action',
    action: data.action,        // 'accepted', 'denied', 'cancelled', 'rerolled', 'expired'
    appUid: data.appUid,
    team: data.team,
    admin: data.admin,
    adminName: data.adminName || null,
    applicant: data.applicant || null,
    applicantName: data.applicantName || null,
    reason: data.reason || null,
    role: data.role || null,
    timestamp: Date.now(),
  });
  return _writeAudit(audit);
};

// Get audit entries with optional filters
const getAuditLog = (filters = {}) => {
  const audit = _readAudit();
  let entries = audit.entries || [];

  if (filters.type) entries = entries.filter(e => e.type === filters.type);
  if (filters.user) entries = entries.filter(e => e.user === filters.user || e.admin === filters.user);
  if (filters.command) entries = entries.filter(e => e.command === filters.command);
  if (filters.since) entries = entries.filter(e => e.timestamp >= filters.since);
  if (filters.limit) entries = entries.slice(-filters.limit);

  return entries;
};

// Get a summary of admin activity
const getAdminActivity = (days = 7) => {
  const since = Date.now() - (days * 24 * 60 * 60 * 1000);
  const entries = getAuditLog({ since });
  const activity = {};

  for (const entry of entries) {
    const admin = entry.admin || entry.user;
    if (!admin) continue;
    if (!activity[admin]) {
      activity[admin] = { accepted: 0, denied: 0, cancelled: 0, rerolled: 0, commands: 0 };
    }
    if (entry.type === 'admin_action') {
      if (entry.action === 'accepted') activity[admin].accepted++;
      else if (entry.action === 'denied') activity[admin].denied++;
      else if (entry.action === 'cancelled') activity[admin].cancelled++;
      else if (entry.action === 'rerolled') activity[admin].rerolled++;
    }
    if (entry.type === 'command') activity[admin].commands++;
  }

  return activity;
};

// ── Prefix Persistence ────────────────────────────────────
// Saves prefix to database so it survives git reset on deploy

const getPrefix = () => {
  const settings = readDB(GLOBAL_DB);
  return settings.prefix || null; // null = use config.js default
};

const setPrefix = (newPrefix) => {
  const settings = readDB(GLOBAL_DB);
  settings.prefix = newPrefix;
  writeDB(GLOBAL_DB, settings);
  return true;
};

// ── Member Lifecycle ──────────────────────────────────────

// Get activity stats for a member in a group. Group messages can be keyed by
// PN or LID depending on the WhatsApp event; aggregate all comparable IDs so
// a roster PN doesn't falsely show "never — 0 msgs" when stats were stored as LID.
const getMemberActivity = (groupJid, memberJid) => {
  const statsPath = path.join(DB_PATH, 'groupStats.json');
  let stats;
  try {
    stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  } catch {
    return { totalMessages: 0, daysActive: 0, lastActive: null, firstActive: null, avgPerDay: 0 };
  }

  const groupStats = stats[groupJid];
  if (!groupStats) return { totalMessages: 0, daysActive: 0, lastActive: null, firstActive: null, avgPerDay: 0 };

  return require('./utils/activityMatch').getActivityForMember(
    groupStats,
    memberJid,
    buildComparableIds
  );
};

// ── Owner exclusion helpers ─────────────────────────────────
// Owner numbers must never appear in activity/inactive checks.
// Canonicalized once and cached for the lifetime of the process.
let _ownerDigitSet = null;
const _getOwnerDigits = () => {
  if (_ownerDigitSet) return _ownerDigitSet;
  _ownerDigitSet = new Set(
    (config.ownerNumber || []).map(n => canonicalNumber(n)).filter(Boolean)
  );
  return _ownerDigitSet;
};

// Get all members with their activity stats for a group
const getGroupMemberActivity = (groupJid) => {
  const team = getTeam(groupJid);
  const members = team.members || {};
  const result = {};
  const ownerDigits = _getOwnerDigits();

  for (const [memberJid, memberData] of Object.entries(members)) {
    const digits = canonicalNumber(memberJid);
    if (digits && ownerDigits.has(digits)) continue; // exclude owner numbers from activity tracking
    const activity = getMemberActivity(groupJid, memberJid);
    result[memberJid] = {
      ...memberData,
      ...activity,
      inactive: activity.lastActive
        ? (Date.now() - activity.lastActive) > (30 * 24 * 60 * 60 * 1000) // 30 days
        : false, // never sent a message — not inactive yet, just never active
    };
  }

  return result;
};

// One-read snapshot for the inactivity engine. Unlike the legacy convenience
// getter above, this preserves whether the stats file/group history was
// actually available, so missing/corrupt data cannot be mistaken for silence.
const getGroupMemberActivitySnapshot = (groupJid) => {
  const statsPath = path.join(DB_PATH, 'groupStats.json');
  let stats;
  try {
    stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) throw new Error('invalid groupStats shape');
  } catch (error) {
    return { ok: false, available: false, error: error.message, members: {}, groupStats: null };
  }

  const groupStats = stats[groupJid];
  let available = !!groupStats && typeof groupStats === 'object' && !Array.isArray(groupStats) && Object.keys(groupStats).length > 0;
  if (available) {
    // A syntactically valid JSON file can still contain unusable/incomplete
    // buckets. Fail closed rather than interpreting malformed days as zero
    // activity for every member.
    for (const [date, day] of Object.entries(groupStats)) {
      const dateTs = Date.parse(`${date}T00:00:00Z`);
      const validDate = /^\\d{4}-\\d{2}-\\d{2}$/.test(date) && Number.isFinite(dateTs) &&
        new Date(dateTs).toISOString().slice(0, 10) === date;
      const validDay = day && typeof day === 'object' && !Array.isArray(day) &&
        day.users && typeof day.users === 'object' && !Array.isArray(day.users) &&
        Object.values(day.users).every(count => Number.isFinite(count) && count >= 0);
      if (!validDate || !validDay) { available = false; break; }
    }
  }
  const team = getTeam(groupJid) || {};
  const ownerDigits = _getOwnerDigits();
  const members = {};
  for (const [memberJid, memberData] of Object.entries(team.members || {})) {
    const digits = canonicalNumber(memberJid);
    if (digits && ownerDigits.has(digits)) continue;
    const activity = groupStats
      ? require('./utils/activityMatch').getActivityForMember(groupStats, memberJid, buildComparableIds)
      : { totalMessages: 0, daysActive: 0, lastActive: null, firstActive: null, avgPerDay: 0 };
    members[memberJid] = {
      ...memberData,
      ...activity,
      inactive: activity.lastActive
        ? (Date.now() - activity.lastActive) > (30 * 24 * 60 * 60 * 1000)
        : false,
    };
  }
  return { ok: true, available, members, groupStats: groupStats || {} };
};

// Get inactive members (no messages in X days)
const getInactiveMembers = (groupJid, days = 30) => {
  const all = getGroupMemberActivity(groupJid);
  const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);
  const inactive = {};

  for (const [jid, data] of Object.entries(all)) {
    if (!data.lastActive || data.lastActive < cutoff) {
      inactive[jid] = data;
    }
  }

  return inactive;
};

// Message count for a member inside the last `days` days (from daily stats)
// LID-safe: stats may be keyed by PN or LID depending on how WhatsApp
// delivered each message — sum every comparable variant so a member isn't
// counted as 0 msgs (wrongful-kick risk when minMessages > 1).
const getMessagesInWindow = (groupJid, memberJid, days, groupStatsOverride) => {
  let groupStats = groupStatsOverride;
  if (!groupStats) {
    const statsPath = path.join(DB_PATH, 'groupStats.json');
    let stats;
    try {
      stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    } catch {
      return 0;
    }
    groupStats = stats[groupJid];
  }
  if (!groupStats) return 0;

  const variants = new Set([memberJid, ...buildComparableIds(memberJid)]);
  const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);
  let total = 0;
  for (const [date, dayData] of Object.entries(groupStats)) {
    const dateTs = new Date(date).getTime();
    if (!(dateTs >= cutoff)) continue;
    if (!dayData.users) continue;
    for (const [uid, count] of Object.entries(dayData.users)) {
      if (variants.has(uid)) {
        total += count || 0;
        continue;
      }
      // Different key form (e.g. lid vs pn) — check comparable variants
      for (const v of buildComparableIds(uid)) {
        if (variants.has(v)) { total += count || 0; break; }
      }
    }
  }
  return total;
};

// ── Owner-Demoted Blacklist ──────────────────────────────────
// When owner demotes someone, they can NEVER be promoted by anyone else
// Structure: { "groupJid": { "memberJid": { demotedBy, date } } }

const OWNER_DEMOTED_DB = path.join(DB_PATH, 'ownerDemoted.json');

const addOwnerDemoted = (groupJid, memberJid, ownerJid) => {
  const data = readDB(OWNER_DEMOTED_DB);
  if (!data[groupJid]) data[groupJid] = {};
  const num = _normalizeJid(memberJid);
  data[groupJid][num] = { demotedBy: ownerJid, date: new Date().toISOString() };
  writeDB(OWNER_DEMOTED_DB, data);
};

const isOwnerDemoted = (groupJid, memberJid) => {
  const data = readDB(OWNER_DEMOTED_DB);
  if (!data[groupJid]) return false;
  const num = _normalizeJid(memberJid);
  return !!data[groupJid][num];
};

const removeOwnerDemoted = (groupJid, memberJid) => {
  const data = readDB(OWNER_DEMOTED_DB);
  if (data[groupJid]) {
    const num = _normalizeJid(memberJid);
    delete data[groupJid][num];
    if (Object.keys(data[groupJid]).length === 0) delete data[groupJid];
    writeDB(OWNER_DEMOTED_DB, data);
  }
};

// ── Owner-Muted Groups ───────────────────────────────────────
// When owner mutes, only owner can unmute
// Structure: { "groupJid": { mutedBy, date } }

const OWNER_MUTED_DB = path.join(DB_PATH, 'ownerMuted.json');

const setOwnerMuted = (groupJid, ownerJid) => {
  const data = readDB(OWNER_MUTED_DB);
  data[groupJid] = { mutedBy: ownerJid, date: new Date().toISOString() };
  writeDB(OWNER_MUTED_DB, data);
};

const isOwnerMuted = (groupJid) => {
  const data = readDB(OWNER_MUTED_DB);
  return !!data[groupJid];
};

const clearOwnerMuted = (groupJid) => {
  const data = readDB(OWNER_MUTED_DB);
  delete data[groupJid];
  writeDB(OWNER_MUTED_DB, data);
};

module.exports = {
  getGroupSettings,
  updateGroupSettings,
  getMessagesInWindow,
  getUser,
  updateUser,
  getWarnings,
  addWarning,
  removeWarning,
  clearWarnings,
  getModerators,
  addModerator,
  removeModerator,
  isModerator,
  getGlobalSettings,
  updateGlobalSettings,
  getApprovedNumbers,
  canonicalNumber,
  addApprovedNumber,
  removeApprovedNumber,
  isApprovedNumber,
  getTeamAdmins,
  addTeamAdmin,
  removeTeamAdmin,
  isTeamAdmin,

  // Crew functions
  getCrew,
  updateCrew,
  getTeam,
  updateTeam,
  addCrewMember,
  removeCrewMember,
  updateCrewMember,
  getCrewMember,
  getCrewMemberAnyVariant,
  getCrewMembers,
  addCrewEvent,
  getCrewEvents,
  getCrewEvent,
  removeCrewEvent,
  addApplicant,
    getApplicants,
    removeApplicant,
    trackProcessedApp,
    getProcessedApp,
    removeProcessedApp,
    expireOldPendingApps,
    hasPendingApplication,
    getAllTeams,
    generateAppUid,
    getApplicantByUid,
    getMemberTeams,
    isInCrewAnywhere,
    findMemberAcrossTeams,

  // Custom roles
  getCustomRoles,
  setCustomRoles,

  // Team mapping
  setTeamMap,
  removeTeamMap,
  getTeamMap,
  resolveTeam,
  resolveTeamWithConfig,

  // Pending application checks
  hasPendingApplicationsForTeam,
  hasPendingApplicationsForAnyTeam,
  addTeamAdminTeam,
  removeTeamAdminTeam,

  // Auto-unblock tracking
  getAutoUnblockedTeamAdmins,
  addAutoUnblockedTeamAdmin,
  removeAutoUnblockedTeamAdmin,
  isAutoUnblockedTeamAdmin,

  // Auto-detect team admins
  syncTeamAdminsFromGroup,
  pruneTeamAdmins,

  // Owner-promoted admin protection
  getOwnerPromotedAdmins,
  addOwnerPromotedAdmin,
  isOwnerPromotedAdmin,
  getOwnerPromotedAdmin,
  incrementDemoteAttempts,
  removeOwnerPromotedAdmin,

  // Owner-added member protection
  isOwnerAddedMember,
  addOwnerAddedMember,
  removeOwnerAddedMember,
  isOwnerProtected,
  getKickAttempts,
  incrementKickAttempts,
  resetKickAttempts,

  // Kick bans (owner-kicked — only owner may re-add)
  isBanned,
  banMember,
  unbanMember,

  // Audit log
  logCommand,
  logProtection,
  logAdminAction,
  getAuditLog,
  getAdminActivity,

  // Prefix persistence
  getPrefix,
  setPrefix,

  // Member lifecycle
  getMemberActivity,
  getGroupMemberActivity,
  getGroupMemberActivitySnapshot,
  getInactiveMembers,

  // Owner-demoted blacklist (promote blocked unless owner)
  addOwnerDemoted,
  isOwnerDemoted,
  removeOwnerDemoted,

  // Owner-muted groups (unmute blocked unless owner)
  setOwnerMuted,
  isOwnerMuted,
  clearOwnerMuted,

  // JID validation
  validateJid,

  // Cache management
  flushAll,
  flushDB,
  flushCrew,
  reloadDB,
};
