/**
 * AdminPush Command — push a replied message to the admins of the security teams
 *
 * Usage:
 *   .adminpush all            DM every admin of all 5 crewTeams groups
 *   .adminpush SSRS           DM the admins of that team only
 *   .adminpush all group      post once in each group, tagging its admins
 *   .adminpush SSRS both      DM the admins AND post in the group
 *
 * Reuses announce.js internals (HD resolve, size guard, one-shot thumbnail)
 * so both commands share the same media pipeline.
 */

const config = require('../../config');
const { voice } = require('../../utils/format');
const { _internals: A } = require('./announce');

const DELIVERIES = ['dm', 'group', 'both'];

// Security teams only — SSGENERAL is the general crew group, not a
// security team, so it is never part of this command (not even in `all`).
const SECURITY_TEAMS = ['SSRS', 'KSSPS', 'KSSMP', 'KSSMS'];

function getTeamGroups() {
  return Object.entries(config.crewTeams || {})
    .filter(([abbrev]) => SECURITY_TEAMS.includes(String(abbrev).toUpperCase()))
    .map(([abbrev, t]) => ({
      abbrev: abbrev.toUpperCase(),
      jid: t.jid,
      name: t.name,
    }));
}

function resolveTeam(spec) {
  if (!spec) return null;
  const s = String(spec).trim().toLowerCase().replace(/\s+/g, '');
  const teams = getTeamGroups();
  for (const t of teams) {
    if (t.abbrev.toLowerCase() === s) return t;
  }
  const matches = teams.filter(t =>
    t.name.toLowerCase().replace(/\s+/g, '').includes(s)
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return { ambiguous: matches };
  return null;
}

// Phone-number jid from any raw value ('2783…', '2783…@s.whatsapp.net').
function toPnJid(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
}

// DM jid for a group participant.
// Prefer phoneNumber (real number even when the id is an @lid), then a
// PN-shaped id, then the id itself as a last resort.
function adminDmJid(p) {
  const pn = toPnJid(p.phoneNumber);
  if (pn) return pn;
  const id = p.id || p.jid || p.participant || '';
  if (typeof id === 'string' && id.includes('@')) return id;
  return id ? `${id}@s.whatsapp.net` : null;
}

function adminLabel(p) {
  const raw = p.name || p.notify || p.phoneNumber || p.id || '';
  return String(raw).split('@')[0];
}

// One person = one DM, even when they admin several groups and one group
// exposes them as @lid while another gives their phone number.
// Pass 1 builds a lid→phone map from EVERY participant in the target groups,
// pass 2 dedupes admins on the phone form when we know it. Group mentions
// keep the raw id — WhatsApp tags people by the id that group knows.
function collectAdmins(groupData) {
  const lidToPn = new Map();
  for (const g of groupData) {
    for (const p of g.participants || []) {
      const pn = toPnJid(p.phoneNumber);
      const id = p.id || p.jid || p.participant;
      if (pn && typeof id === 'string' && id.includes('@')) lidToPn.set(id, pn);
    }
  }

  const unique = new Map();
  const mentionsByGroup = new Map();

  for (const g of groupData) {
    const mentions = [];
    const admins = (g.participants || []).filter(
      p => p.admin === 'admin' || p.admin === 'superadmin'
    );
    for (const p of admins) {
      const raw = p.id || p.lid || p.phoneNumber;
      if (raw) mentions.push(raw);

      let jid = adminDmJid(p);
      if (!jid) continue;
      jid = lidToPn.get(jid) || jid;
      const entry = unique.get(jid) || {
        jid,
        label: adminLabel(p),
        teams: new Set(),
        // @lid with no phone number anywhere in the group data — WhatsApp
        // often does not deliver DMs to raw LID addresses.
        lidOnly: jid.endsWith('@lid'),
      };
      entry.teams.add(g.abbrev);
      unique.set(jid, entry);
    }
    mentionsByGroup.set(g.jid, mentions);
  }

  return { adminList: [...unique.values()], mentionsByGroup };
}

function buildContent(type, quoted, mediaBuffer, mediaProps, nlCtx) {
  if (type === 'text') {
    return { text: A.getText(quoted), ...nlCtx };
  }
  if (type === 'image' && mediaBuffer) {
    return { image: mediaBuffer, caption: A.getCaption(quoted), ...mediaProps, ...nlCtx };
  }
  if (type === 'video' && mediaBuffer) {
    return { video: mediaBuffer, caption: A.getCaption(quoted), ...mediaProps, ...nlCtx };
  }
  if (type === 'document' && mediaBuffer) {
    return {
      document: mediaBuffer,
      fileName: quoted.documentMessage?.fileName || 'document',
      mimetype: quoted.documentMessage?.mimetype || 'application/octet-stream',
      caption: quoted.documentMessage?.caption,
      ...nlCtx,
    };
  }
  if (type === 'audio' && mediaBuffer) {
    return {
      audio: mediaBuffer,
      mimetype: quoted.audioMessage?.mimetype || 'audio/ogg; codecs=opus',
      ...nlCtx,
    };
  }
  if (type === 'sticker') {
    const obj = { mimetype: quoted.stickerMessage?.mimetype || 'image/webp' };
    if (mediaBuffer) obj.sticker = mediaBuffer;
    if (nlCtx?.contextInfo) obj.contextInfo = nlCtx.contextInfo;
    return obj;
  }
  throw new Error('Unsupported type or missing media');
}

module.exports = {
  name: 'adminpush',
  aliases: ['apush'],
  category: 'owner',
  reactions: { received: '🛡️', done: '📨' },
  description: 'Push a replied message to the admins of the security teams',
  usage: '.adminpush <all|team> [dm|group|both]',
  ownerOnly: true,
  _internals: { getTeamGroups, resolveTeam, toPnJid, adminDmJid, adminLabel, collectAdmins, buildContent },

  async execute(sock, msg, args, extra) {
    const prefix = config.prefix || '.';
    const usage =
      `Reply to the message you want pushed\n\n` +
      `Usage:\n` +
      `• \`${prefix}adminpush all\` — every admin, all 4 security teams\n` +
      `• \`${prefix}adminpush SSRS\` — that team's admins only\n` +
      `• \`${prefix}adminpush all group\` — post in the groups, tag admins\n` +
      `• \`${prefix}adminpush SSRS both\` — DM the admins + group post`;

    try {
      // ── Must be replying to a message ─────────────────────
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const quoted = ctx?.quotedMessage;
      if (!quoted) {
        extra.fail();
        return extra.reply(`❌ *ERROR*\n\n${usage}`);
      }

      // ── Parse filter + delivery ───────────────────────────
      const filter = (args?.[0] || '').toLowerCase();
      const delivery = (args?.[1] || 'dm').toLowerCase();

      if (!filter) {
        extra.fail();
        return extra.reply(`❌ *ERROR*\n\nWhich teams? ${usage}`);
      }
      if (!DELIVERIES.includes(delivery)) {
        extra.fail();
        return extra.reply(
          `❌ *ERROR*\n\nUnknown delivery: ${delivery}\n\nUse: \`${prefix}adminpush ${filter} dm\`, \`group\`, or \`both\``
        );
      }

      let groups;
      if (filter === 'all') {
        groups = getTeamGroups();
      } else {
        const team = resolveTeam(filter);
        if (!team || team.ambiguous) {
          extra.fail();
          const list = getTeamGroups()
            .map(t => `• ${t.abbrev} — ${t.name}`)
            .join('\n');
          const detail = team?.ambiguous
            ? `\n\n${team.ambiguous.map(t => `• ${t.abbrev} — ${t.name}`).join('\n')}\n\nBe specific, ${voice.tag('err')}`
            : '';
          return extra.reply(
            `❌ *ERROR*\n\nUnknown team: ${filter}${detail || `\n\nTeams:\n${list}`}`
          );
        }
        groups = [team];
      }

      // ── Collect admins from each target group ─────────────
      const failed = [];
      const groupData = [];

      for (const g of groups) {
        try {
          const meta = await sock.groupMetadata(g.jid);
          groupData.push({ ...g, participants: meta.participants || [] });
        } catch (e) {
          failed.push(`${g.name}: unavailable`);
          console.error(`[ADMINPUSH] groupMetadata failed for ${g.name} (${g.jid}):`, e.message);
        }
      }

      const { adminList, mentionsByGroup } = collectAdmins(groupData);
      if (!adminList.length) {
        extra.fail();
        return extra.reply(`❌ *ERROR*\n\nNo admins found in those groups, ${voice.tag('err')}`);
      }

      // ── Detect content type ───────────────────────────────
      const type = A.detectType(quoted);
      if (!type) {
        extra.fail();
        return extra.reply(
          `❌ *ERROR*\n\nThat message type won't work, ${voice.tag('err')}\n` +
          `I can push: text, photo, video, document, audio, sticker`
        );
      }

      // ── HD pairing: forward the HD rendition when one exists ──
      let store = null;
      try {
        ({ store } = require('../../index'));
      } catch (e) {
        console.error('[ADMINPUSH] store unavailable, staying on SD:', e.message);
      }
      const { ref: mediaRef, usingHd } = A.resolveMediaRef(
        store, msg.key.remoteJid, ctx, quoted, type, msg.key
      );

      // ── Size guard — a huge download takes the whole box down ──
      let mediaBytes = 0;
      if (type !== 'text') {
        mediaBytes = A.getFileLength(mediaRef.message, type);
        const limitMb = A.MEDIA_LIMITS_MB[type];
        const mediaMb = mediaBytes / (1024 * 1024);
        if (limitMb && mediaMb > limitMb) {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\nThat ${type} is ${mediaMb.toFixed(0)} MB — over my ${limitMb} MB push limit, ${voice.tag('err')}\n` +
            `Send it as a link instead`
          );
        }
      }

      const deliveryLabel = delivery === 'both' ? 'DM + GROUP' : delivery.toUpperCase();
      console.log(
        `[ADMINPUSH] filter=${filter} delivery=${delivery} type=${type} ` +
        `size=${(mediaBytes / 1048576).toFixed(1)}MB groups=${groups.length} admins=${adminList.length}`
      );

      // ── Download media once (HD first, SD fallback) ────────
      let mediaBuffer = null;
      if (type !== 'text') {
        mediaBuffer = await A.downloadOne(mediaRef);
        if (!mediaBuffer && usingHd) {
          console.error('[ADMINPUSH] HD download failed, falling back to SD');
          mediaBuffer = await A.downloadOne({ message: quoted, key: msg.key });
        }
        if (!mediaBuffer && type !== 'sticker') {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\nCouldn't grab the media, ${voice.tag('err')}\nTry a different message`
          );
        }
      }

      // ── Precompute thumbnail once (skips Baileys per-send encode) ──
      const mediaProps = await A.buildMediaProps(mediaBuffer, type);

      // ── Build the send list: DMs first, then group posts ───
      const doDm = delivery === 'dm' || delivery === 'both';
      const jobs = [];
      if (doDm) {
        for (const a of adminList) {
          jobs.push({
            jid: a.jid,
            label: `${a.label} (${[...a.teams].join('/')})`,
            mentions: [],
            group: false,
            lidOnly: a.lidOnly,
          });
          console.log(
            `[ADMINPUSH] DM target: ${a.label} → ${a.jid}` +
            (a.lidOnly ? ' ⚠️ LID-ONLY (no phone number in group metadata)' : '')
          );
        }
      }
      if (delivery === 'group' || delivery === 'both') {
        for (const g of groups) {
          if (!mentionsByGroup.has(g.jid)) continue; // metadata failed → already tallied
          jobs.push({
            jid: g.jid,
            label: g.name,
            mentions: mentionsByGroup.get(g.jid),
            group: true,
          });
        }
      }

      // ── Canary: prove the DM path BEFORE blasting the list ──
      // A cheap text ping to whoever ran the command. If this fails,
      // every admin DM would have failed too — abort instead of
      // burning through the list (and so the operator gets an answer).
      if (doDm && extra.sender) {
        try {
          await sock.sendMessage(extra.sender, {
            text: `🛡️ *ADMIN PUSH canary*\n\nDM path OK — pushing to ${adminList.length} admin(s) now…`,
          });
        } catch (err) {
          console.error(`[ADMINPUSH] canary DM failed (${extra.sender}):`, err.message);
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\nDM path is dead — canary to you failed — try again\n` +
            `Aborted before DMing ${adminList.length} admin(s), ${voice.tag('err')}`
          );
        }
      }

      // ── Send SEQUENTIALLY — one media encode at a time ─────
      const results = [];
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        try {
          const nlCtx = job.group ? A.newsletterContext() : {};
          const content = buildContent(type, quoted, mediaBuffer, mediaProps, nlCtx);
          if (job.mentions.length) content.mentions = job.mentions;
          const res = await sock.sendMessage(job.jid, content);
          // proto.WebMessageInfo.Status.ERROR === 0 — WhatsApp accepted
          // the call but rejected the message. Without this check the
          // summary claims "Sent" for deliveries that never happened.
          if (res?.status === 0) {
            throw new Error('WhatsApp returned status ERROR');
          }
          results.push({ ...job, ok: true });
        } catch (err) {
          results.push({ ...job, ok: false, err: err.message });
          failed.push(`${job.label}: unavailable`);
          console.error(`[ADMINPUSH] Failed → ${job.label} (${job.jid}):`, err.message);
        }
        if (i < jobs.length - 1) {
          await new Promise(r => setTimeout(r, A.SEND_GAP_MS));
        }
      }
      mediaBuffer = null;

      // ── Summary — one line per recipient, so delivery is auditable ──
      // Count from `results`, not `jobs.length - failed.length`: `failed`
      // also holds groupMetadata failures whose group never became a job,
      // so the old subtraction under-counted successful deliveries.
      const sent = results.filter(r => r.ok).length;
      const teamNames = groups.map(g => g.abbrev).join(', ');
      const dmResults = results.filter(r => !r.group);
      const lidOnly = adminList.filter(a => a.lidOnly);

      const summary =
        `✅ *ADMIN PUSH COMPLETE*\n\n` +
        `📢 Delivery: *${deliveryLabel}*\n` +
        `👥 Teams: *${teamNames}* (${groups.length} of ${getTeamGroups().length})\n` +
        `👤 Admins: *${adminList.length}*\n` +
        `✅ Sent: *${sent}*\n` +
        (failed.length
          ? `❌ Failed: *${failed.length}*\n${failed.map(f => `  • ${f}`).join('\n')}\n`
          : '') +
        (dmResults.length ? `\n*DM deliveries:*\n${dmResults.map(r => `  ${r.ok ? '✅' : '❌ ' + r.err} ${r.label}${r.lidOnly ? ' ⚠️lid' : ''}`).join('\n')}\n` : '') +
        (lidOnly.length
          ? `\n⚠️ ${lidOnly.length} admin(s) have *no phone number* in group metadata (lid-only) — WhatsApp may not deliver DMs to them. Ask them to save your bot's number.`
          : '') +
        `\n_Slammed Society CPM_ ${voice.lead('neutral')}`;

      await extra.reply(summary);
    } catch (error) {
      console.error('AdminPush error:', error);
      extra.fail();
      await extra.reply(`❌ *ERROR*\n\n${voice.openErr()} — try again`);
    }
  },
};
