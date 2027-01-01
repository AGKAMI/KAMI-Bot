/**
 * Start Command — onboarding entry point (like Telegram /start).
 * Works in DMs + groups. Shows welcome + 3 buttons:
 *   Menu, Apply for Security Team, Make Order
 *
 * Apply flow: shows team cards -> confirmation -> DM application form.
 * Already-accepted teams are hidden from the team card list.
 */

const path = require('path');
const fs = require('fs');
const config = require('../../config');
const database = require('../../database');
const { pick, SLANG, mention, voice } = require('../../utils/format');
const { normalizeJidWithLid, buildComparableIds, updateBlockStatusSafe, inBlocklist } = require('../../utils/jidHelper');
const { sendButtons, onButton, isOwnerJid } = require('../../utils/buttonHelper');
const { TEAMS } = require('../crew/crewForms');
const { createApplication } = require('../crew/applyHelper');
const { sendMainMenu: sendOrderMenu } = require('./order');

// Team display order
const TEAM_ORDER = ['KSSMP', 'KSSPS', 'SSRS', 'KSSMS'];

// Team theme emojis
const TEAM_EMOJI = {
  SSRS:  '\u{1F7E2}\u{1F535}\u{1F7E1}',
  KSSPS: '\u{26AB}\u{1F534}\u{26AA}',
  KSSMP: '\u{1F535}\u{26AA}\u{1FA75}',
  KSSMS: '\u{26AB}\u{26AA}\u{1F534}',
};

// Fallback image
const BOT_IMAGE = path.join(__dirname, '../../utils/bot_image.jpg');

function getTeamImage(teamKey) {
  const imgPath = config.crewTeams?.[teamKey]?.image;
  if (imgPath) {
    // Resolve relative to project root (config stores ./utils/...)
    const resolved = path.resolve(imgPath);
    if (fs.existsSync(resolved)) return resolved;
    if (fs.existsSync(imgPath)) return imgPath;
  }
  return BOT_IMAGE;
}

function buildTeamCaption(teamKey) {
  const team = config.crewTeams[teamKey];
  const meta = TEAMS[teamKey];
  let text = `${TEAM_EMOJI[teamKey]} *${team.name.toUpperCase()}*\n`;
  text += `----------\n`;
  text += `\u{1F6E1}\uFE0F *Role:* ${meta.role}\n`;
  if (team.description) text += `\u{1F4CB} *Info:* ${team.description}\n`;
  if (team.cars) text += `\u{1F697} *Cars:* ${team.cars}`;
  return text;
}

// Do two jids point at the same human? Covers PN vs LID (and unknown
// mappings where both sides fall back to their own form)
function jidsMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const av = buildComparableIds(a);
  const bv = buildComparableIds(b);
  return av.some(v => bv.includes(v));
}

// Is this jid one of the bot owner's numbers? (owner bypass for the group
// check below — KAMI sits in every team group and would otherwise get
// "nothing to apply for" when testing the flow)
function isOwnerNumber(jid) {
  if (!jid) return false;
  const candidates = new Set([String(jid)]);
  try {
    const normalized = normalizeJidWithLid(jid);
    if (normalized) candidates.add(normalized);
    for (const variant of buildComparableIds(jid)) candidates.add(String(variant));
  } catch (_) {}
  const numbers = new Set([...candidates].map(database.canonicalNumber).filter(Boolean));
  return (config.ownerNumber || []).some(owner => numbers.has(database.canonicalNumber(owner)));
}

// Every team the applicant is already tied to:
//   rosterTeams  — on the crew DB roster (member keys may be PN *or* LID jids,
//                  so both sides get variant-expanded before comparing)
//   pendingTeams — pending application(s), could be more than one team
//   groupTeams   — sitting in the team's WhatsApp group but missing from the
//                  roster (added manually) — createApplication would reject
//                  them there anyway, so don't tease them with the card
async function getTakenTeams(sock, applicantJid) {
  const rosterTeams = new Set();
  const pendingTeams = new Set();
  const groupTeams = new Set();
  const membershipUnknown = new Set();
  if (!applicantJid) return { rosterTeams, pendingTeams, groupTeams, membershipUnknown };

  for (const [key, team] of Object.entries(config.crewTeams || {})) {
    if (key === 'SSGENERAL') continue;

    try {
      const members = database.getCrewMembers(team.jid) || {};
      for (const memberJid of Object.keys(members)) {
        if (jidsMatch(memberJid, applicantJid)) { rosterTeams.add(key); break; }
      }
      const apps = database.getApplicants(team.jid) || {};
      for (const app of Object.values(apps)) {
        if (app.status === 'pending' && jidsMatch(app.jid, applicantJid)) {
          pendingTeams.add(key);
          break;
        }
      }
    } catch (error) {
      console.warn(`[START] Could not verify roster/application state for ${key}: ${error.message}`);
      membershipUnknown.add(key);
    }

    // Never assume an owner is outside the groups. The old owner bypass hid
    // this check, so owners who belonged to every team were offered every card.
    // Metadata failure is unknown, not proof of non-membership.
    try {
      if (!sock || !team.jid) throw new Error('group metadata unavailable');
      const meta = await sock.groupMetadata(team.jid);
      if (!meta || !Array.isArray(meta.participants)) throw new Error('group roster unavailable');
      if (meta.participants.some(p => jidsMatch(p.id || p.jid || p.participant, applicantJid) || jidsMatch(p.lid, applicantJid))) {
        groupTeams.add(key);
      }
    } catch (error) {
      console.warn(`[START] Could not verify group membership for ${key}: ${error.message}`);
      membershipUnknown.add(key);
    }
  }

  return { rosterTeams, pendingTeams, groupTeams, membershipUnknown };
}

// Teams the applicant can still apply for, in card order. Unknown state is
// excluded: a failed roster lookup must never cause a duplicate invite/card.
async function getAvailableTeams(sock, applicantJid) {
  const { rosterTeams, pendingTeams, groupTeams, membershipUnknown } = await getTakenTeams(sock, applicantJid);
  const available = TEAM_ORDER.filter(k =>
    !rosterTeams.has(k) && !pendingTeams.has(k) && !groupTeams.has(k) && !membershipUnknown.has(k));
  return { available, rosterTeams, pendingTeams, groupTeams, membershipUnknown };
}

// Send the team cards (filtered by the user's existing membership)
async function sendOwnerTeamStatus(sock, ownerJid) {
  const { rosterTeams, pendingTeams, groupTeams, membershipUnknown } = await getTakenTeams(sock, ownerJid);
  const allTeams = TEAM_ORDER.filter(key => config.crewTeams?.[key]);
  const allGroupsConfirmed = allTeams.length > 0 && allTeams.every(key => groupTeams.has(key));
  const lines = allTeams.map(key => {
    const labels = [];
    if (groupTeams.has(key)) labels.push('already in the group');
    if (rosterTeams.has(key)) labels.push('on the roster');
    if (pendingTeams.has(key)) labels.push('application pending');
    if (membershipUnknown.has(key)) labels.push('membership could not be verified');
    if (!labels.length) labels.push('not currently a member');
    return `• *${config.crewTeams[key].name || key}* — ${labels.join('; ')}`;
  });
  const summary = allGroupsConfirmed
    ? `You're already in every team group — no team cards or application DMs were sent.`
    : `Owner account detected — no team cards, unblock notice, temporary DM access, or application form was sent.`;
  const text =
    `👑 *OWNER TEAM STATUS*\n\n${summary}` +
    (lines.length ? `\n\n${lines.join('\n')}` : '') +
    (membershipUnknown.size
      ? `\n\n⚠️ Membership could not be verified for ${[...membershipUnknown].join(', ')}. Those teams were not treated as available.`
      : '');
  const dmJid = toDmJid(ownerJid);
  await sock.sendMessage(dmJid, { text });
  return { owner: true, allGroupsConfirmed, rosterTeams, pendingTeams, groupTeams, membershipUnknown };
}

async function sendTeamCards(sock, from, applicantJid, prepared = null) {
  // Owner accounts are administrators, not applicants. Keep this guard here
  // as well as in the button handlers so stale/forged flows cannot leak cards.
  if (isOwnerNumber(applicantJid)) return sendOwnerTeamStatus(sock, applicantJid);

  const { available, rosterTeams, pendingTeams, groupTeams, membershipUnknown } =
    prepared || await getAvailableTeams(sock, applicantJid);

  if (available.length === 0) {
    let why;
    if (membershipUnknown.size) {
      why = `I couldn't safely verify your membership/application status for *${[...membershipUnknown].join(', ')}*.\n\n` +
        `No cards were sent for unverified teams. Ask an admin to check the roster, then try again.`;
    } else if (rosterTeams.size || groupTeams.size) {
      const already = [...new Set([...rosterTeams, ...groupTeams])].map(key => config.crewTeams[key]?.name || key);
      why = `You're already in ${already.map(name => `*${name}*`).join(', ')}.\n\n` +
        `Chat to an admin if you want to move teams.`;
    } else if (pendingTeams.size) {
      why = `You've already got applications waiting for *${[...pendingTeams].join(', ')}*.\n\n` +
        `Let them get reviewed, or chat to an admin.`;
    } else {
      why = `There are no verified teams available to apply for right now. Ask an admin to check the team setup.`;
    }
    await sock.sendMessage(from, {
      text: `\u{1F4CB} *SECURITY TEAMS*\n\n${why}`,
    });
    return { sent: 0, available: [], membershipUnknown };
  }

  let sent = 0;
  for (const teamKey of available) {
    const imgPath = getTeamImage(teamKey);
    const team = config.crewTeams[teamKey];
    const meta = TEAMS[teamKey];
    const emoji = TEAM_EMOJI[teamKey];

    const caption =
      `${emoji} *${team.name}*\n` +
      `${meta.role}\n` +
      (team.description ? `${team.description}\n` : '') +
      (team.cars ? `\u{1F697} ${team.cars}` : '');

    // Send image with join button — caption on image, short text on buttons
    const joinBtn = { id: `start:join:${teamKey}`, text: `${emoji} Join ${teamKey} \u2014 ${team.name}` };
    if (fs.existsSync(imgPath)) {
      const imageBuffer = fs.readFileSync(imgPath);
      await sendButtons(sock, from, {
        text: caption,
        buttonText: `\u{1F4AC} _Tap below to apply_`,
        footer: config.botName || 'KAMI Bot',
        buttons: [joinBtn],
        image: imageBuffer,
      });
      sent++;
    } else {
      await sendButtons(sock, from, {
        text: caption,
        footer: config.botName || 'KAMI Bot',
        buttons: [joinBtn],
      });
      sent++;
    }
  }
  if (membershipUnknown.size) {
    await sock.sendMessage(from, {
      text: `⚠️ I couldn't verify membership for *${[...membershipUnknown].join(', ')}*, so those options were left out. Ask an admin to check them before trying again.`,
    });
  }
  return { sent, available, membershipUnknown };
}

// Convert sender JID (may be LID) to a proper DM JID
function toDmJid(sender) {
  const resolved = normalizeJidWithLid(sender);
  // normalizeJidWithLid returns full JID like 27840820712@s.whatsapp.net
  // If it returned a hosted JID, strip to phone + @s.whatsapp.net
  const phone = resolved.split(':')[0].split('@')[0];
  return phone + '@s.whatsapp.net';
}

// Send confirmation message
async function sendConfirmation(sock, from, teamKey) {
  const team = config.crewTeams[teamKey];
  const meta = TEAMS[teamKey];
  const emoji = TEAM_EMOJI[teamKey];

  const text =
    `${emoji} *${team.name.toUpperCase()}*\n` +
    `----------\n\n` +
    `\u{1F6E1}\uFE0F *Role:* ${meta.role}\n` +
    (team.cars ? `\u{1F697} *Cars:* ${team.cars}\n\n` : '\n') +
    `_Apply for ${team.name}?_`;

  await sendButtons(sock, from, {
    text,
    footer: config.botName || 'KAMI Bot',
    buttons: [
      { id: `start:confirm:${teamKey}`, text: '\u2705 Yes, Apply' },
      { id: 'start:back', text: '\u21A9\uFE0F Not Sure / Go Back' },
    ],
  });
}

// The unblock notice sent to the applicant's DM BEFORE the team cards
async function sendApplyDmNotice(sock, dmJid) {
  if (isOwnerNumber(dmJid)) return false;
  await sendButtons(sock, dmJid, {
    text:
      `🔓 *UNBLOCKED — FOR NOW*\n\n` +
      `I've let you through to apply for security ${voice.tag('neutral')}\n\n` +
      `⚠️ *Until your application is done, your number can only:*\n` +
      `• Apply for security\n` +
      `• Make orders\n\n` +
      `DM me for anything else and you're blocked again`,
    footer: config.botName || 'KAMI Bot',
  });
}

// ============================================================
// COMMAND
// ============================================================

module.exports = {
  name: 'start',
  reactions: { received: '🚀', done: '🎬' },
  aliases: [],
  category: 'general',
  description: 'Start here — apply for a security team, check the commands',
  usage: '.start',

  async execute(sock, msg, args, extra) {
    try {
      const applicantJid = extra.sender;

      // Welcome text
      const summary =
        `\u{1F916} *KAMI BOT*\n` +
        `----------\n\n` +
        `Aweh — welcome to the Slammed Society, ${voice.mate()}\n\n` +
        `Hit a button to get going \u2B05\uFE0F`;

      await sendButtons(sock, extra.from, {
        text: summary,
        footer: config.botName || 'KAMI Bot',
        buttons: [
          { id: 'start:menu', text: '\u{1F4CB} Menu' },
          { id: 'start:apply', text: '\u{1F4CB} Apply for Security Team' },
          { id: 'start:order', text: '\u{1F6D2} Make Order' },
        ],
      }, msg);

    } catch (error) {
      console.error('[START] Error:', error);
      extra.fail();
      await extra.reply(`\u274C _${voice.openErr()} - try again_`);
    }
  },
};

// ============================================================
// BUTTON HANDLERS
// ============================================================

// Menu -> show the menu
onButton('start:menu', async (sock, msg, from) => {
  const prefix = config.prefix || '.';
  // Build and send the menu text (button mode version)
  const summary =
    `\u{1F916} *KAMI BOT*\n` +
    `----------\n\n` +
    `\u{1F44B} Hit a button for that section \u2B05\uFE0F\n\n` +
    `_Full list: ${prefix}menu all_`;

  await sendButtons(sock, from, {
    text: summary,
    footer: config.botName || 'KAMI Bot',
    header: 'KAMI BOT',
    buttons: [
      { id: 'menu:admin',   text: '\u{1F4CB} Admin' },
      { id: 'menu:crew',    text: '\u{1F6E1}\uFE0F Crew' },
      { id: 'menu:general', text: '\u{1F3E0} General' },
      { id: 'menu:ai',      text: '\u{1F916} AI' },
      { id: 'menu:media',   text: '\u{1F3AC} Media' },
      { id: 'menu:fun',     text: '\u{1F389} Fun' },
      { id: 'menu:games',   text: '\u{1F3AE} Games' },
      { id: 'menu:utility', text: '\u{1F527} Utility' },
      { id: 'menu:owner',   text: '\u{1F451} Owner' },
      { id: 'menu:more',    text: '\u{1F4C2} More' },
    ],
  }, msg);
});

// Apply -> send team cards via DM (not in group)
onButton('start:apply', async (sock, msg, from, sender) => {
  // Owner gets a private status summary, never the applicant flow.
  if (isOwnerJid(msg, sender) || isOwnerNumber(sender)) {
    await sendOwnerTeamStatus(sock, sender);
    return;
  }
  const dmJid = toDmJid(sender);
  // Preflight membership before changing block state or opening a temporary
  // DM window. If all cards are filtered out (or verification is unavailable),
  // send only the explanation — never claim that a form was DM'd.
  const availability = await getAvailableTeams(sock, sender);
  if (!availability.available.length) {
    await sendTeamCards(sock, dmJid, sender, availability);
    return;
  }

  try { await updateBlockStatusSafe(sock, dmJid, 'unblock'); } catch (e) {}
  const { allowTempDm } = require('../../handler');
  allowTempDm(dmJid);
  allowTempDm(sender);

  try {
    await sendApplyDmNotice(sock, dmJid);
    const result = await sendTeamCards(sock, dmJid, sender, availability);
    if (result?.sent > 0 && from.endsWith('@g.us')) {
      await sock.sendMessage(from, {
        text: `💬 _Team options DM'd — check your messages, ${voice.mate()}_`,
      }, { quoted: msg });
    }
    if (!result?.sent) {
      console.warn(`[START] No team cards were delivered to ${sender} after the availability check`);
    }
  } catch (error) {
    console.error('[START] Team selection delivery failed:', error.message);
    await sock.sendMessage(from, {
      text: `❌ Couldn't deliver the team options. No application has been started — try again or ask an admin to check your DM settings.`,
    }, { quoted: msg });
  }
});

// Make Order -> send order menu to DM
onButton('start:order', async (sock, msg, from, sender) => {
  const isGroup = from.endsWith('@g.us');
  if (isGroup) {
    await sock.sendMessage(from, {
      text: `💬 _DM'd you the catalog, ${voice.mate()} — go have a look_`,
    }, { quoted: msg });
  }
  const dmJid = toDmJid(sender);

  // Owner bypass: owner has full access — no unblock check, no restriction message.
  // Button handlers receive (sock, msg, from, sender) — `extra` does not exist here.
  if (isOwnerJid(msg, sender)) {
    await sendOrderMenu(sock, dmJid, msg);
    return;
  }

  // Unblock so DMs land + mark them temp-allowed (orders/apply only)
  let wasBlocked = false;
  try { await updateBlockStatusSafe(sock, dmJid, 'unblock'); } catch (e) {}
  try {
    wasBlocked = inBlocklist(await sock.fetchBlocklist(), dmJid);
  } catch (e) {
    console.error('[ORDER] fetchBlocklist failed:', e.message);
    wasBlocked = true; // assume blocked if we can't check — send message to be safe
  }
  const { allowTempDm } = require('../../handler');
  allowTempDm(dmJid);
  allowTempDm(sender);

  // Only tell them we unblocked them if they were actually blocked
  if (wasBlocked) {
    await sendButtons(sock, dmJid, {
      text:
        `🔓 *UNBLOCKED — FOR NOW*\n\n` +
        `I've let you through so you can browse the catalog and make your order ${voice.tag('neutral')}\n\n` +
        `⚠️ *Until your order is done, your number can only:*\n` +
        `• Make orders\n` +
        `• Apply for security\n\n` +
        `DM me for anything else and you're blocked again`,
      footer: config.botName || 'KAMI Bot',
    });
  } else {
    await sendButtons(sock, dmJid, {
      text:
        `🔓 *DMs open*\n\n` +
        `Go ahead — browse the catalog and make your order.\n\n` +
        `⚠️ *Until your order is done, your number can only:*\n` +
        `• Make orders\n` +
        `• Apply for security\n\n` +
        `DM me for anything else and you're blocked again`,
      footer: config.botName || 'KAMI Bot',
    });
  }

  await sendOrderMenu(sock, dmJid, msg);
});

// Join a team -> send confirmation
onButton('start:join:', async (sock, msg, from, sender, btnId) => {
  const teamKey = btnId.replace('start:join:', '');
  if (!config.crewTeams[teamKey]) return;
  if (isOwnerJid(msg, sender) || isOwnerNumber(sender)) {
    await sendOwnerTeamStatus(sock, sender);
    return;
  }
  const isGroup = from.endsWith('@g.us');
  
  if (isGroup) {
    await sock.sendMessage(from, {
      text: `\u{1F4AC} _check your DMs for the confirmation._`,
    }, { quoted: msg });
  }
  
  // Send confirmation to DM
  const dmJid = toDmJid(sender);
  console.log('[JOIN BTN] sender:', sender, '→ dmJid:', dmJid);
  await sendConfirmation(sock, dmJid, teamKey);
});

// Confirm -> create application + DM wizard
onButton('start:confirm:', async (sock, msg, from, sender, btnId) => {
  const teamKey = btnId.replace('start:confirm:', '');
  if (!config.crewTeams[teamKey]) return;
  if (isOwnerJid(msg, sender) || isOwnerNumber(sender)) {
    await sendOwnerTeamStatus(sock, sender);
    return;
  }

  const result = await createApplication(sock, sender, teamKey, {
    replyFn: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
    from,
    applyingForSomeone: false,
  });

  if (result.ok) {
    await sock.sendMessage(from, {
      text:
        `\u2705 *APPLICATION STARTED*\n\n` +
        `\u{1F6E1}\uFE0F *Team:* ${teamKey} \u2014 ${config.crewTeams[teamKey].name}\n` +
        `\u{1F4CB} *App ID:* ${result.app.appUid}\n\n` +
        `\u{1F4AC} I dropped the form in your DMs.\n\n` +
        `_${voice.greetOpen()}, good luck!_`,
    }, { quoted: msg });
  }
});

// Back -> re-show team cards (via DM)
onButton('start:back', async (sock, msg, from, sender) => {
  const dmJid = toDmJid(sender);
  await sendTeamCards(sock, dmJid, sender);
});

// Shared with .apply (owner can push the team selection to someone's DMs)
module.exports.sendTeamCards = sendTeamCards;
module.exports.toDmJid = toDmJid;
module.exports.sendApplyDmNotice = sendApplyDmNotice;
module.exports.getAvailableTeams = getAvailableTeams;
module.exports.getTakenTeams = getTakenTeams;
module.exports.isOwnerNumber = isOwnerNumber;
module.exports.sendOwnerTeamStatus = sendOwnerTeamStatus;
