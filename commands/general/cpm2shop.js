/**
 * CPM2 Shop Window — live CPM2 catalogue from the VANTA GARAGE app.
 * Usage: .cpm2  (or the CPM2 button in .order)
 *
 * This command holds NO catalogue and NO images: everything is pulled from
 * the app's public products API on every request and images are sent BY URL
 * (WhatsApp fetches them itself). Payment never happens here — each car
 * hands the customer to the app (Telegram/browser) or to the owner.
 */

const config = require('../../config');
const { sendButtons } = require('../../utils/buttonHelper');
const { voice } = require('../../utils/format');
const { normalizeJidWithLid } = require('../../utils/jidHelper');

const API_BASE = (process.env.VANTA_API_URL || 'https://cpm2-bay.vercel.app/api/store').replace(/\/$/, '');
const WEB_BASE = (process.env.VANTA_WEB_URL || 'https://cpm2-bay.vercel.app').replace(/\/$/, '');
const OWNER_WA = process.env.OWNER_WA || 'https://wa.me/27683993925';
// 8 per page, NOT 9: a paged row carries up to 8 item buttons + Prev + Next
// = 10, which is exactly nativeFlowMessage's cap. At 9 the row was 11 buttons
// and sendButtons sliced the overflow — always Next — off every page after
// the first, so paging died one tap in (47 cars, six pages, no way forward).
const PER_PAGE = 8;
const FETCH_TIMEOUT_MS = 15000;

// ── helpers ──────────────────────────────────────────────────

function formatCents(cents, currency = 'ZAR') {
  const value = Number(cents || 0) / 100;
  try {
    return new Intl.NumberFormat('en-ZA', { style: 'currency', currency }).format(value);
  } catch {
    // Unexpected currency code from the API — Intl throws RangeError
    return `R${value.toFixed(2)}`;
  }
}

// Group clicks must be redirected to a real DM jid. A raw sender can be a
// LID (xxx@lid, digits ≠ phone number) — normalize before building the DM jid.
function toDmJid(sender) {
  const resolved = normalizeJidWithLid(sender);
  if (!resolved) return null;
  const phone = resolved.split(':')[0].split('@')[0];
  return phone + '@s.whatsapp.net';
}

async function fetchCpm2Catalogue() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(`${API_BASE}/products?game=cpm2`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    const products = Array.isArray(body?.products) ? body.products : [];
    return products;
  } finally {
    clearTimeout(timer);
  }
}

function stockLabel(p) {
  if (Number(p.stockQuantity) === 0) return '❌ Out of stock';
  if (p.exclusivity === 'one_of_one') return '💎 ONE OF ONE';
  if (p.exclusivity === 'limited_edition') return '⭐ Limited edition';
  if (p.availabilityState === 'limited') return '⏳ Limited stock';
  return '✅ In stock';
}

// ── menus ────────────────────────────────────────────────────

/** CPM2 section picker — same shape as CPM1: accounts / cars. */
async function sendCpm2Sections(sock, chatId, quoted) {
  await sendButtons(sock, chatId, {
    text: '\u{1F3AE} *CPM2 STORE*\n\n_Pick what you\'re shopping for:_',
    buttons: [
      { id: 'order:cpm2:accounts:0', text: '\u{1F464} Accounts' },
      { id: 'order:cpm2:cars:0', text: '\u{1F697} Cars' },
      { id: 'order:main', text: '\u2B05\u{FE0F} Back' },
    ],
  }, quoted);
}

/** One CPM2 section, live from the app. `section` is 'cars' or 'accounts'. */
async function sendCpm2Section(sock, chatId, section, page, quoted) {
  const isAccounts = section === 'accounts';
  // The public products API takes only q/featured/game — there is NO `kind`
  // filter, and asking for one silently returns every product in the game
  // (that's how Accounts came to list all 47 cars). Sectioning happens HERE:
  // accounts = kind "account" (the app's Accounts hub tile); cars = everything
  // else, mirroring the app's two-section CPM2 hub.
  const url = `${API_BASE}/products?game=cpm2`;

  let products;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    products = Array.isArray(body?.products) ? body.products : [];
    // Section the flat API result the way the app's hub does (the API has
    // no kind filter — see the url comment above).
    products = isAccounts
      ? products.filter((p) => p.kind === 'account')
      : products.filter((p) => p.kind !== 'account');
  } catch (err) {
    const label = isAccounts ? 'CPM2 ACCOUNTS' : 'CPM2 CARS';
    const emoji = isAccounts ? '\u{1F464}' : '\u{1F697}';
    return sendButtons(sock, chatId, {
      text: `❌ *CAN'T REACH THE STORE*\n\n_${label} unavailable right now — ${voice.tag('err')}_`,
      buttons: [
        { id: `order:cpm2:${section}:0`, text: '\u{1F504} Try Again' },
        { id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back' },
      ],
    }, quoted);
  }

  const label = isAccounts ? 'CPM2 ACCOUNTS' : 'CPM2 CARS';
  const emoji = isAccounts ? '\u{1F464}' : '\u{1F697}';

  if (products.length === 0) {
    return sendButtons(sock, chatId, {
      text: `${emoji} *${label}*\n\n\u23F3 _Nothing listed here yet._`,
      buttons: [{ id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back' }],
    }, quoted);
  }

  const totalPages = Math.ceil(products.length / PER_PAGE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PER_PAGE;
  const batch = products.slice(start, start + PER_PAGE);
  const isLast = start + PER_PAGE >= products.length;

  // No slot-reserving needed: 8 items + Prev + Back = 10 fits the cap, so a
  // full final page shows every car on it.
  const buttons = batch.map((p) => ({
    id: `order:cpm2item:${p.id}`,
    text: `${emoji} ${p.name} — ${formatCents(p.basePriceCents, p.currency)}`,
  }));

  if (safePage > 0) buttons.push({ id: `order:cpm2:${section}:${safePage - 1}`, text: '\u2B05\u{FE0F} Prev' });
  if (!isLast) buttons.push({ id: `order:cpm2:${section}:${safePage + 1}`, text: 'Next \u{1F51B}' });
  if (isLast) buttons.push({ id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back to CPM2' });

  await sendButtons(sock, chatId, {
    text: safePage === 0
      ? `${emoji} *${label}*\n\n_${products.length} available — pick one:_`
      : `${emoji} *${label}* — page ${safePage + 1}/${totalPages}:`,
    buttons,
  }, quoted);
}

async function sendCpm2Item(sock, chatId, productId, quoted) {
  let products;
  try {
    products = await fetchCpm2Catalogue();
  } catch (err) {
    return sendButtons(sock, chatId, {
      text: `❌ *CAN'T REACH THE GARAGE*\n\n_Try again in a moment._`,
      buttons: [{ id: 'order:cpm2:sections', text: '⬅️ Back to CPM2' }],
    }, quoted);
  }

  const p = products.find((x) => String(x.id) === String(productId));
  if (!p) {
    return sendButtons(sock, chatId, {
      text: `❌ *BUILD NOT FOUND*\n\n_It may have sold or been unpublished._`,
      buttons: [{ id: 'order:cpm2:sections', text: '⬅️ Back to CPM2' }],
    }, quoted);
  }

  const price = formatCents(p.basePriceCents, p.currency);
  const text =
    `🏁 *VANTA GARAGE — CPM2*\n\n` +
    `🚗 *${p.name}*\n\n` +
    `💰 *Price:* ${price}\n` +
    (p.starsPrice ? `⭐ *Stars:* ~${p.starsPrice}\n` : '') +
    `📦 *Stock:* ${stockLabel(p)}\n` +
    (p.description ? `\n📝 _${p.description}_\n` : '') +
    `\n_Ordering happens in the garage app — card, Instant EFT or Telegram Stars._`;

  const buttons = [
    { text: '🛒 Order It Yourself', url: `${WEB_BASE}/store/products/${p.id}` },
    { text: '💬 Chat To The Owner', url: OWNER_WA },
    { id: 'order:cpm2:sections', text: '⬅️ Back to CPM2' },
  ];

  // Image BY URL — WhatsApp fetches it; nothing is ever written to bot disk.
  const image = p.coverUrl ? { url: p.coverUrl } : undefined;
  await sendButtons(sock, chatId, {
    text,
    buttonText: `👇 _Order ${p.name}:_`,
    buttons,
    image,
  }, quoted);
}

// ── command definition ───────────────────────────────────────
module.exports = {
  name: 'cpm2',
  reactions: { received: '🏁', done: '🏁' },
  aliases: ['shop2', 'garage'],
  category: 'general',
  description: 'Browse the live CPM2 catalogue from the VANTA GARAGE app',
  usage: '.cpm2',
  sendCpm2Sections, // exported for order.js's CPM2 button
    sendCpm2Section, // exported for order.js's CPM2 section rows
    sendCpm2Item, // exported for order.js's CPM2 product rows

  async execute(sock, msg, args, extra) {
    try {
      const from = extra.from;
      const isGroup = from.endsWith('@g.us');
      const target = isGroup ? toDmJid(extra.sender) : from;
      if (isGroup) {
        await sock.sendMessage(from, { text: `🏁 _check your DMs for the CPM2 garage._` }, { quoted: msg });
      }
      if (!target) return;
      // Unblock so DMs land (same as .order's group → DM redirect)
      try { await sock.updateBlockStatus(target, 'unblock'); } catch (e) {}
      await sendCpm2Sections(sock, target, msg);
    } catch (error) {
      console.error('[CPM2SHOP] command error:', error);
      extra.fail();
      await extra.reply(`❌ _${voice.openErr()} — couldn't load the CPM2 garage_`);
    }
  },
};