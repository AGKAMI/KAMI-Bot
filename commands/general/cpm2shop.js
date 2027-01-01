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

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Categories come from the STORE (single source of truth) — the bot never
// keeps its own copy. 5-minute cache: the picker re-fetches often enough to
// pick up new categories without hammering the API on every page tap.
const CATEGORY_TTL_MS = 5 * 60 * 1000;
let categoryCache = { at: 0, rows: null };

async function fetchCpm2Categories() {
  if (categoryCache.rows && Date.now() - categoryCache.at < CATEGORY_TTL_MS) {
    return categoryCache.rows;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(`${API_BASE}/categories?game=cpm2`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    const cats = Array.isArray(body?.categories) ? body.categories : [];
    categoryCache = { at: Date.now(), rows: cats };
    return cats;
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

// ── category banners ──
// Each store category carries a cover imageUrl (e.g. /covers/categories/cpm2-coupes.jpg).
// WhatsApp fetches images by URL, so we never hold images locally — we just send the URL.
// Banner is cosmetic: a failure never blocks the store flow.
async function sendCategoryBanner(sock, chatId, category, quoted) {
  const imageUrl = category?.imageUrl;
  if (!imageUrl) return; // CPM1 categories have no cover yet — skip silently
  const full = imageUrl.startsWith('http') ? imageUrl : `${WEB_BASE}${imageUrl}`;
  try {
    await sock.sendMessage(chatId, {
      image: { url: full },
      caption: `*${category.name.toUpperCase()}*\n_${category.description || 'Store category'}_`,
    }, { quoted });
  } catch (e) {
    // Banner is cosmetic — swallow so the store still lands.
    }
    }

    /** CPM2 category picker — the store's taxonomy (Coupes/Sedans/Hatchbacks/
 * 4x4s/SUVs/Van), fetched live. Cars lands HERE first now, not on a flat
 * 47-car dump. */
async function sendCpm2Categories(sock, chatId, quoted) {
  let cats;
  try {
    cats = await fetchCpm2Categories();
  } catch {
    return sendButtons(sock, chatId, {
      text: `❌ *CAN'T REACH THE STORE*\n\n_Categories unavailable right now — ${voice.tag('err')}_`,
      buttons: [
        { id: 'order:cpm2:cars:0', text: '\u{1F504} Try Again' },
        { id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back' },
      ],
    }, quoted);
  }

  if (cats.length === 0) {
    // Store has no categories (shouldn't happen) — degrade to the full list.
    return sendCpm2Section(sock, chatId, 'cars', 0, quoted);
  }

  const buttons = cats.map((c) => ({
    id: `order:cpm2:cat:${c.id}:0`,
    text: `\u{1F697} ${c.name}`,
  }));
  buttons.push({ id: 'order:cpm2:cars:all', text: '\u{1F4E6} All Cars' });
  buttons.push({ id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back' });

  await sendButtons(sock, chatId, {
    text: '\u{1F3AE} *CPM2 CARS*\n\n_Pick a category:_',
    buttons,
  }, quoted);
}

/** One CPM2 category, paged. Nav (Prev/Next) is a SEPARATE message, never
 * sharing the 10-button native-flow cap with the item row — a combined 10
 * button row is exactly at the cap, and rows at the cap are where the Next
 * tap kept dying for customers. */
async function sendCpm2CategoryList(sock, chatId, categoryId, page, quoted) {
  let products;
  let cats;
  try {
    [products, cats] = await Promise.all([fetchCpm2Catalogue(), fetchCpm2Categories()]);
  } catch {
    return sendButtons(sock, chatId, {
      text: `❌ *CAN'T REACH THE STORE*\n\n_${voice.tag('err')}_`,
      buttons: [
        { id: `order:cpm2:cat:${categoryId}:0`, text: '\u{1F504} Try Again' },
        { id: 'order:cpm2:cats', text: '\u2B05\u{FE0F} Back' },
      ],
    }, quoted);
  }

  const cat = cats.find((c) => String(c.id) === String(categoryId));
  if (!cat) {
    return sendCpm2Categories(sock, chatId, quoted);
  }

  // Category banner first — the store's cover image for this category.
  await sendCategoryBanner(sock, chatId, cat, quoted);

  const list = products.filter(
    (p) => p.kind !== 'account' && String(p.categoryId) === String(categoryId),
  );

  if (list.length === 0) {
    return sendButtons(sock, chatId, {
      text: `\u{1F697} *CPM2 ${cat.name.toUpperCase()}*\n\n\u23F3 _Nothing listed here yet._`,
      buttons: [{ id: 'order:cpm2:cats', text: '\u2B05\u{FE0F} Back' }],
    }, quoted);
  }

  const totalPages = Math.ceil(list.length / PER_PAGE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const batch = list.slice(safePage * PER_PAGE, safePage * PER_PAGE + PER_PAGE);
  const emoji = '\u{1F697}';

  const itemButtons = batch.map((p) => ({
    id: `order:cpm2item:${p.id}`,
    text: `${emoji} ${p.name} — ${formatCents(p.basePriceCents, p.currency)}`,
  }));

  await sendButtons(sock, chatId, {
    text: safePage === 0
      ? `${emoji} *CPM2 ${cat.name.toUpperCase()}*\n\n_${list.length} available — pick one:_`
      : `${emoji} *CPM2 ${cat.name.toUpperCase()}* — page ${safePage + 1}/${totalPages}:`,
    buttons: itemButtons,
  }, quoted);

  const nav = [];
  if (safePage > 0) nav.push({ id: `order:cpm2:cat:${categoryId}:${safePage - 1}`, text: '\u2B05\u{FE0F} Prev' });
  if (safePage + 1 < totalPages) nav.push({ id: `order:cpm2:cat:${categoryId}:${safePage + 1}`, text: 'Next \u{1F51B}' });
  nav.push({ id: 'order:cpm2:cats', text: '\u2B05\u{FE0F} Categories' });
  await delay(300);
  await sendButtons(sock, chatId, { text: `\u{1F4C4} Page ${safePage + 1}/${totalPages}:`, buttons: nav }, quoted);
}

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
  // The cars section is reached from the category picker, so its pager and
  // retry ids live in their own family (order:cpm2:cars:all:<page>).
  // `order:cpm2:cars:<page>` is the PICKER route — a flat-list Next built
  // on the old ids would open the picker instead of page 2. Declared up
  // here because the fetch's catch block builds a retry row from it.
  const navBase = isAccounts ? `order:cpm2:${section}` : 'order:cpm2:cars:all';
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
        { id: `${navBase}:0`, text: '\u{1F504} Try Again' },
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

  const itemButtons = batch.map((p) => ({
    id: `order:cpm2item:${p.id}`,
    text: `${emoji} ${p.name} — ${formatCents(p.basePriceCents, p.currency)}`,
  }));

  await sendButtons(sock, chatId, {
    text: safePage === 0
      ? `${emoji} *${label}*\n\n_${products.length} available — pick one:_`
      : `${emoji} *${label}* — page ${safePage + 1}/${totalPages}:`,
    buttons: itemButtons,
  }, quoted);

  // Nav is its own message: the item row + Prev/Next used to share one
  // 10-button native-flow row (exactly at the cap), and at the cap the Next
  // tap kept dying for customers. Split rows never hit the ceiling.
  const nav = [];
  if (safePage > 0) nav.push({ id: `${navBase}:${safePage - 1}`, text: '\u2B05\u{FE0F} Prev' });
  if (!isLast) nav.push({ id: `${navBase}:${safePage + 1}`, text: 'Next \u{1F51B}' });
  if (isLast) nav.push({ id: 'order:cpm2:sections', text: '\u2B05\u{FE0F} Back to CPM2' });
  if (nav.length > 0) {
    await delay(300);
    await sendButtons(sock, chatId, { text: `\u{1F4C4} Page ${safePage + 1}/${totalPages}:`, buttons: nav }, quoted);
  }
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
    sendCpm2Categories, // exported for order.js's category picker + retry rows
    sendCpm2Section, // exported for order.js's CPM2 section rows
    sendCpm2CategoryList, // exported for order.js's category rows
    sendCpm2Item, // exported for order.js's CPM2 product rows
  sendCategoryBanner, // exported for order.js's CPM1 category rows

  async execute(sock, msg, args, extra) {
    try {
      const from = extra.from;
      const isGroup = from.endsWith('@g.us');
      const target = isGroup ? toDmJid(extra.sender) : from;
      if (isGroup) {
        await sock.sendMessage(from, { text: `🏁 _check your DMs for the CPM2 garage._` }, { quoted: msg });
      }
      // In-place fallback (2026-12-17 lockdown): the group nudge above says
      // "check your DMs" — when the DM jid fails to resolve, the menu must
      // still answer in place instead of a silent no-op (dead-button report).
      const dest = target || from;
      // Unblock so DMs land (only on the real DM jid — never the group jid)
      if (target) { try { await sock.updateBlockStatus(target, 'unblock'); } catch (e) {} }
      await sendCpm2Sections(sock, dest, msg);
    } catch (error) {
      console.error('[CPM2SHOP] command error:', error);
      extra.fail();
      await extra.reply(`❌ _${voice.openErr()} — couldn't load the CPM2 garage_`);
    }
  },
};