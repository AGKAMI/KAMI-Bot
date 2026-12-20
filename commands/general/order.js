/**
 * Make Order Command — interactive product catalog with CTA buttons.
 * Usage: .order
 *
 * Flow: Main menu → Category → Item → CTA URL (opens WhatsApp Business catalog)
 * All menus use nativeFlowMessage buttons.
 */

const fs = require('fs');
const path = require('path');
const config = require('../../config');
const { sendButtons, onButton } = require('../../utils/buttonHelper');
const { pick, SLANG, voice } = require('../../utils/format');
const { normalizeJidWithLid } = require('../../utils/jidHelper');
const { sendCpm2Sections, sendCpm2Categories, sendCpm2Section, sendCpm2CategoryList, sendCpm2Item } = require('./cpm2shop');

const navDelay = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolve DM JID from sender (redirects group clicks to DM)
function toDmJid(sender) {
  const resolved = normalizeJidWithLid(sender);
  if (!resolved) return null;
  const phone = resolved.split(':')[0].split('@')[0];
  return phone + '@s.whatsapp.net';
}

// ── Load catalog ────────────────────────────────────────────
// Module-load read: a corrupt/missing catalog.json used to crash the
// ENTIRE bot at boot. Fail soft — the order command reports the problem
// instead of taking everything down.
let catalog = { landingPage: '', flags: {}, security: {}, police: {}, premium: {}, mods: {}, accounts: {} };
try {
  catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '../../catalog.json'), 'utf8'));
} catch (e) {
  console.error('[ORDER] catalog.json unreadable — order command degraded:', e.message);
}

// ── Category definitions ────────────────────────────────────
const CATEGORIES = [
  { id: 'flag',     label: '\u{1F1FF}\u{1F1E6}\u{1F697} Flag Cars',      emoji: '\u{1F1FF}\u{1F1E6}\u{1F697}' },
  { id: 'security', label: '\u{1F6E1}\u{FE0F} Security Cars',            emoji: '\u{1F6E1}\u{FE0F}' },
  { id: 'police',   label: '\u{1F6A8} Police Cars',                       emoji: '\u{1F6A8}' },
  { id: 'premium',  label: '\u{1F48E}\u{1F3CE}\u{FE0F} Premium Cars',    emoji: '\u{1F48E}\u{1F3CE}\u{FE0F}' },
  { id: 'mods',     label: '\u{1F527} Mods',                              emoji: '\u{1F527}' },
  { id: 'accounts', label: '\u{1F4B0} Accounts & Currency',               emoji: '\u{1F4B0}' },
];

// ── Mod sub-categories ──────────────────────────────────────
const MOD_SUBS = [
  { id: 'headlights', label: '\u{1F526} Glowing Headlights', type: 'colors', items: [
    { key: 'headlights-red',    label: '\u{1F534} Red \u{1F526}',    color: '\u{1F534}' },
    { key: 'headlights-blue',   label: '\u{1F535} Blue \u{1F526}',   color: '\u{1F535}' },
    { key: 'headlights-green',  label: '\u{1F7E2} Green \u{1F526}',  color: '\u{1F7E2}' },
    { key: 'headlights-yellow', label: '\u{1F7E1} Yellow \u{1F526}', color: '\u{1F7E1}' },
    { key: 'headlights-purple', label: '\u{1F7E3} Purple \u{1F526}', color: '\u{1F7E3}' },
    { key: 'headlights-orange', label: '\u{1F7E0} Orange \u{1F526}', color: '\u{1F7E0}' },
    { key: 'headlights-cyan',   label: '\u{1F535}\u{FE0F} Cyan \u{1F526}', color: '\u{1F535}\u{FE0F}' },
    { key: 'headlights-pink',   label: '\u{1F496} Pink \u{1F526}',   color: '\u{1F496}' },
  ]},
  { id: 'callipers', label: '\u{1F534} Glowing Callipers', type: 'colors', items: [
    { key: 'callipers-red',    label: '\u{1F534} Red',    color: '\u{1F534}' },
    { key: 'callipers-blue',   label: '\u{1F535} Blue',   color: '\u{1F535}' },
    { key: 'callipers-green',  label: '\u{1F7E2} Green',  color: '\u{1F7E2}' },
    { key: 'callipers-yellow', label: '\u{1F7E1} Yellow', color: '\u{1F7E1}' },
    { key: 'callipers-purple', label: '\u{1F7E3} Purple', color: '\u{1F7E3}' },
    { key: 'callipers-orange', label: '\u{1F7E0} Orange', color: '\u{1F7E0}' },
    { key: 'callipers-cyan',   label: '\u{1F535}\u{FE0F} Cyan', color: '\u{1F535}\u{FE0F}' },
  ]},
  { id: 'shinnyrims', label: '\u2728 Shinny Rims', type: 'single', itemKey: 'shiny-rims' },
];

// ── Premium cars (paginated, 9 per page) ────────────────────
// `|| {}` — a catalog.json that parses but has no `premium` block must not
// throw at module load (that kills the whole command file at boot).
const PREMIUM_KEYS = Object.keys(catalog.premium || {});
const PREMIUM_PER_PAGE = 9;

// ── Helpers ──────────────────────────────────────────────────
const delay = (ms) => new Promise(r => setTimeout(r, ms));

function getItem(itemId) {
  for (const cat of ['flags', 'security', 'police', 'premium', 'mods', 'accounts']) {
    if (catalog[cat]?.[itemId]) return catalog[cat][itemId];
  }
  return null;
}

function getCatalogLink(item) {
  if (item?.catalog) return item.catalog;
  return catalog.landingPage;
}

function hasImage(item) {
  if (!item?.image) return false;
  if (item.image.startsWith('http')) return true; // app-hosted image (URL)
  return fs.existsSync(path.join(__dirname, '../../', item.image)); // legacy local
}

// ── Menu builders ────────────────────────────────────────────

async function sendMainMenu(sock, chatId, quoted) {
  // Game picker ONLY. The CPM1 categories menu used to be fired here a second
  // time after a delay, unconditionally, which dumped the CPM1 menu on the
  // customer before they had chosen a game. It belongs to the order:cpm1
  // handler alone -- you only see it if you press CPM1 Store.
  //
  // No flag emoji on the game buttons: the SA flag is a flag-CAR marker, and
  // CPM1 is not a South African game, so it carried no meaning here.
  const gameButtons = [
      { id: 'order:cpm2:sections', text: 'CPM2 Store' },
      { id: 'order:cpm1', text: 'CPM1 Store' },
    ];
  await sendButtons(sock, chatId, {
    text: '\u{1F6D2} *MAKE ORDER*\n\n_Pick a game:_',
    buttons: gameButtons,
  }, quoted);
}

async function sendCategoryMenu(sock, chatId, catId, quoted) {
  const cat = CATEGORIES.find(c => c.id === catId);
  if (!cat) return;

  const items = Object.entries(catalog[catId === 'flag' ? 'flags' : catId] || {});
  if (items.length === 0) {
    return sendButtons(sock, chatId, {
      text: `${cat.emoji} *${cat.label.toUpperCase()}*\n\n\u23F3 _Coming soon — no items yet_`,
      buttons: [{ id: 'order:main', text: '\u2B05\u{FE0F} Back' }],
    }, quoted);
  }

  // Send items in batches of 9, with back button in last batch
  for (let i = 0; i < items.length; i += 9) {
    const batch = items.slice(i, i + 9);
    const isLastBatch = i + 9 >= items.length;

    // In last batch, reserve 1 slot for back button
    const itemSlice = isLastBatch && batch.length === 9 ? batch.slice(0, 8) : batch;
    const buttons = itemSlice.map(([key, item]) => ({
      id: `order:item:${key}`,
      text: `\u{1F697} ${item.name} \u2014 ${item.price}`,
    }));

    // Add back button to last batch
    if (isLastBatch) {
      buttons.push({ id: 'order:main', text: '\u2B05\u{FE0F} Back to categories' });
    }

    const text = i === 0
      ? `${cat.emoji} *${cat.label.toUpperCase()}*\n\n_Pick an item:_`
      : `More items:`;

    await sendButtons(sock, chatId, { text, buttons }, quoted);
    if (i + 9 < items.length) await delay(1200);
  }
}

async function sendModsMenu(sock, chatId, quoted) {
  // Show sub-category buttons: Headlights, Callipers, Shinny Rims
  const buttons = MOD_SUBS.map(sub => ({
    id: `order:sub:${sub.id}`,
    text: sub.label,
  }));
  buttons.push({ id: 'order:main', text: '\u2B05\u{FE0F} Back' });

  await sendButtons(sock, chatId, {
    text: '\u{1F527} *MODS*\n\n_Pick a mod category:_',
    buttons,
  }, quoted);
}

async function sendModColorMenu(sock, chatId, subId, quoted) {
  const sub = MOD_SUBS.find(s => s.id === subId);
  if (!sub) return;

  const items = sub.items;

  // Send items in batches of 9, back button in last batch
  for (let i = 0; i < items.length; i += 9) {
    const batch = items.slice(i, i + 9);
    const isLastBatch = i + 9 >= items.length;

    const itemSlice = isLastBatch && batch.length === 9 ? batch.slice(0, 8) : batch;
    const buttons = itemSlice.map(item => ({
      id: `order:item:${item.key}`,
      text: item.label,
    }));

    if (isLastBatch) {
      buttons.push({ id: 'order:cat:mods', text: '\u2B05\u{FE0F} Back to Mods' });
    }

    const text = i === 0
      ? `*${sub.label}*\n_Pick a color:_`
      : `More colors:`;

    await sendButtons(sock, chatId, { text, buttons }, quoted);
    if (i + 9 < items.length) await delay(1200);
  }
}

async function sendPremiumMenu(sock, chatId, page, quoted) {
  const start = page * PREMIUM_PER_PAGE;
  const batch = PREMIUM_KEYS.slice(start, start + PREMIUM_PER_PAGE);
  const totalPages = Math.ceil(PREMIUM_KEYS.length / PREMIUM_PER_PAGE);

  if (batch.length === 0) {
    return sendButtons(sock, chatId, {
      text: `\u{1F48E}\u{1F3CE}\u{FE0F} *PREMIUM CARS*\n\n_No more cars_`,
      buttons: [{ id: 'order:cat:premium:0', text: '\u{1F519} Start Over' }],
    }, quoted);
  }

  const buttons = batch.map(key => {
    const item = catalog.premium[key];
    return {
      id: `order:item:${key}`,
      text: `\u{1F3CE}\u{FE0F} ${item.name} \u2014 ${item.price}`,
    };
  });

  // Add back button to item batch (iPhone fix — back always renders)
  buttons.push({ id: 'order:main', text: '\u2B05\u{FE0F} Back' });

  const text = page === 0
    ? `\u{1F48E}\u{1F3CE}\u{FE0F} *PREMIUM CARS*\n\n_Page ${page + 1}/${totalPages}_`
    : `Page ${page + 1}/${totalPages}:`;

  // Send items + back button together
  await sendButtons(sock, chatId, { text, buttons }, quoted);

  // Nav message — Prev/Next only (the page message above already has Back)
  const navButtons = [];
  if (page > 0) navButtons.push({ id: `order:cat:premium:${page - 1}`, text: '\u{1F519} Prev' });
  if (start + PREMIUM_PER_PAGE < PREMIUM_KEYS.length) {
    navButtons.push({ id: `order:cat:premium:${page + 1}`, text: 'Next \u{1F51B}' });
  }
  if (navButtons.length > 0) {
    await delay(1200);
    await sendButtons(sock, chatId, { text: `📄 Page ${page + 1}/${totalPages} — or navigate:`, buttons: navButtons }, quoted);
  }
}

async function sendItemDetail(sock, chatId, itemId, quoted) {
  const item = getItem(itemId);
  if (!item) {
    return sendButtons(sock, chatId, {
      text: '\u274C *ITEM NOT FOUND*\n\n_This item doesn\'t exist in the catalog_',
      buttons: [{ id: 'order:main', text: '\u2B05\u{FE0F} Back' }],
    }, quoted);
  }

  const catalogLink = getCatalogLink(item);

  // Find which category this item belongs to for back button
  let backCat = 'main';
  for (const catId of ['flags', 'security', 'police', 'premium', 'mods', 'accounts']) {
    if (catalog[catId]?.[itemId]) {
      backCat = catId === 'flags' ? 'flag' : catId;
      break;
    }
  }

  // Check if mod sub-category
  let backId = `order:cat:${backCat}`;
  if (backCat === 'mods') {
    // Find which mod sub
    for (const sub of MOD_SUBS) {
      if (sub.items.some(i => i.key === itemId)) {
        backId = `order:cat:mods`;
        break;
      }
    }
  }
  if (backCat === 'premium') {
    // Go to page 0
    backId = 'order:cat:premium:0';
  }

  const text =
    `\u{1F6D2} *ORDER*\n\n` +
    `\u{1F195} *${item.name}*\n\n` +
    `\u{1F4B0} *Price:* ${item.price}\n` +
    (item.desc ? `\u{1F4DD} *Details:* ${item.desc}\n` : '');

  const buttons = [
    { text: '\u{1F6D2} Order Now', url: catalogLink },
    { id: backId, text: '\u2B05\u{FE0F} Back' },
  ];

  // Send image + buttons (image gets details, button message gets instruction)
  // URL images (converted catalogue) and legacy local files both supported —
  // WhatsApp fetches URL images itself, nothing written to bot disk.
  const imageIsUrl = Boolean(item.image?.startsWith('http'));
  const imgPath = item.image ? path.join(__dirname, '../../', item.image) : null;
  const canSendImage = imageIsUrl || (imgPath && fs.existsSync(imgPath));
  if (canSendImage) {
    try {
      const image = imageIsUrl ? { url: item.image } : fs.readFileSync(imgPath);
      await sendButtons(sock, chatId, {
        text,
        buttonText: `\u{1F6CD}\u{FE0F} _Tap below to order from the catalogue_`,
        buttons,
        image,
      }, quoted);
    } catch (e) {
      await sendButtons(sock, chatId, { text, buttons }, quoted);
    }
  } else {
    await sendButtons(sock, chatId, { text, buttons }, quoted);
  }
}

// ── Button handlers ──────────────────────────────────────────
// All handlers redirect to DM if triggered from a group

// Main menu
onButton('order:main', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  await sendMainMenu(sock, target, msg);
});

// ── CPM1 sections (accounts / cars / services) ────────────────
// Same shape as the app: pick a game, then pick what you're shopping for.
// Source is the bot's own catalog.json, grouped into the three sections.

const CPM1_CAR_CATS = ['flags', 'security', 'police', 'premium'];

/** Category labels/counts for the CPM1 cars picker — same taxonomy as the
 * store's car categories (flag / security / police / premium). */
const CPM1_CAR_CAT_META = [
  { id: 'flags',    label: 'Flag Cars',     emoji: '\u{1F1FF}\u{1F1E6}\u{1F697}' },
  { id: 'security', label: 'Security Cars', emoji: '\u{1F6E1}\u{FE0F}' },
  { id: 'police',   label: 'Police Cars',   emoji: '\u{1F6A8}' },
  { id: 'premium',  label: 'Premium Cars',  emoji: '\u{1F48E}\u{1F3CE}\u{FE0F}' },
];

function cpm1CarItems() {
  const out = [];
  for (const cat of CPM1_CAR_CATS) {
    for (const [key, item] of Object.entries(catalog[cat] || {})) {
      out.push({ key, item, cat });
    }
  }
  return out;
}

function cpm1CarCategoryItems(catId) {
  return Object.entries(catalog[catId] || {}).map(([key, item]) => ({ key, item, cat: catId }));
}

function cpm1AccountItems() {
  return Object.entries(catalog.accounts || {}).map(([key, item]) => ({ key, item }));
}

async function sendCpm1Sections(sock, chatId, quoted) {
  await sendButtons(sock, chatId, {
    text: '\u{1F3AE} *CPM1 STORE*\n\n_Pick what you\'re shopping for:_',
    buttons: [
      { id: 'order:cpm1:accounts', text: '\u{1F464} Accounts' },
      { id: 'order:cpm1:cars', text: '\u{1F697} Cars' },
      { id: 'order:cpm1:services', text: '\u{1F527} Services' },
      { id: 'order:main', text: '\u2B05\u{FE0F} Back' },
    ],
  }, quoted);
}

/** Generic paged list of catalog items, 8 per message (10-button cap with
 * Prev/Next), Back on the last. */
async function sendCpm1List(sock, chatId, title, emoji, entries, page, backId, quoted, finalBackId = 'order:cpm1') {
  // 8 per page, NOT 9: a paged row carries up to 9 item buttons + Prev + Next
  // = 11, and sendButtons slices to the 10-button native-flow limit — the
  // overflow (always Next on every page after the first) was silently
  // dropped, so paging died one tap in. 8 items + Prev + Next = 10 fits.
  const PER = 8;
  const totalPages = Math.max(1, Math.ceil(entries.length / PER));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PER;
  const batch = entries.slice(start, start + PER);
  const isLast = start + PER >= entries.length;

  const itemSlice = isLast && batch.length === PER ? batch.slice(0, PER - 1) : batch;
  const buttons = itemSlice.map((e) => ({
    id: `order:item:${e.key}`,
    text: `${emoji} ${e.item.name} — ${e.item.price}`,
  }));

  if (safePage > 0) buttons.push({ id: `${backId}:${safePage - 1}`, text: '\u2B05\u{FE0F} Prev' });
  if (!isLast) buttons.push({ id: `${backId}:${safePage + 1}`, text: 'Next \u{1F51B}' });
  if (isLast) buttons.push({ id: finalBackId, text: '\u2B05\u{FE0F} Back' });

  await sendButtons(sock, chatId, {
    text: safePage === 0
      ? `${emoji} *${title}*\n\n_${entries.length} available — pick one:_`
      : `${emoji} *${title}* — page ${safePage + 1}/${totalPages}:`,
    buttons,
  }, quoted);
}

// CPM1 game button — section picker (accounts / cars / services)
onButton('order:cpm1', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  await sendCpm1Sections(sock, target, msg);
});

// CPM1 → Accounts
onButton('order:cpm1:accounts', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const items = cpm1AccountItems();
  if (items.length === 0) {
    return sendButtons(sock, target, {
      text: '\u{1F464} *CPM1 ACCOUNTS*\n\n\u23F3 _None yet._',
      buttons: [{ id: 'order:cpm1', text: '\u2B05\u{FE0F} Back' }],
    }, msg);
  }
  await sendCpm1List(sock, target, 'CPM1 ACCOUNTS', '\u{1F4B0}', items, 0, 'order:cpm1:accounts', msg);
});

// CPM1 → Cars → category picker (flag / security / police / premium, live
// counts) — the same taxonomy the store shows. The flat all-cars list stays
// reachable through the legacy pager handler below for buttons already open
// in older chats.
onButton('order:cpm1:cars', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // Unresolvable DM jid (rare LID cases): answer in-place instead of a silent
    // no-op, which reads to the customer as "the button does nothing".
    const dest = target || from;
  const buttons = CPM1_CAR_CAT_META
    .filter((c) => Object.keys(catalog[c.id] || {}).length > 0)
    .map((c) => ({
      id: `order:cpm1:cat:${c.id}:0`,
      text: `${c.emoji} ${c.label} (${Object.keys(catalog[c.id] || {}).length})`,
    }));
  buttons.push({ id: 'order:cpm1', text: '\u2B05\u{FE0F} Back' });
  await sendButtons(sock, dest, {
    text: '\u{1F697} *CPM1 CARS*\n\n_Pick a category:_',
    buttons,
  }, msg);
});

// CPM1 cars → one category, paged (8 items + Prev/Next = the 10-button cap)
onButton('order:cpm1:cat:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  const dest = target || from;
  const parts = btnId.split(':');
  const catId = parts[3];
  const page = parseInt(parts[4]) || 0;
  const meta = CPM1_CAR_CAT_META.find((c) => c.id === catId);
  if (!meta) {
    return sendButtons(sock, dest, {
      text: '\u274C *CATEGORY NOT FOUND*',
      buttons: [{ id: 'order:cpm1:cars', text: '\u2B05\u{FE0F} Back to categories' }],
    }, msg);
  }
  const items = cpm1CarCategoryItems(catId);
  if (items.length === 0) {
    return sendButtons(sock, dest, {
      text: `${meta.emoji} *CPM1 ${meta.label.toUpperCase()}*\n\n\u23F3 _None yet._`,
      buttons: [{ id: 'order:cpm1:cars', text: '\u2B05\u{FE0F} Back' }],
    }, msg);
  }
  await sendCpm1List(sock, dest, `CPM1 ${meta.label.toUpperCase()}`, meta.emoji, items, page, `order:cpm1:cat:${catId}`, msg, 'order:cpm1:cars');
});

// CPM1 → Services (mods: headlights / callipers / shiny rims)
onButton('order:cpm1:services', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  await sendModsMenu(sock, target, msg);
});

// CPM1 section paging
onButton('order:cpm1:cars:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  const dest = target || from;
  const page = parseInt(btnId.split(':')[3]) || 0;
  await sendCpm1List(sock, dest, 'CPM1 CARS', '\u{1F697}', cpm1CarItems(), page, 'order:cpm1:cars', msg);
});

onButton('order:cpm1:accounts:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  const dest = target || from;
  const page = parseInt(btnId.split(':')[3]) || 0;
  await sendCpm1List(sock, dest, 'CPM1 ACCOUNTS', '\u{1F4B0}', cpm1AccountItems(), page, 'order:cpm1:accounts', msg);
});

// CPM2 game button — section picker (accounts / cars)
onButton('order:cpm2:sections', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  await sendCpm2Sections(sock, target, msg);
});

// CPM2 → Cars lands on the category picker (the store's taxonomy:
// Coupes/Sedans/Hatchbacks/4x4s/SUVs/Van), not a 47-car flat dump.
// `dest` fallback answers in-place on unresolvable DM jids — a silent
// return is what reads to the customer as "the button does nothing".
onButton('order:cpm2:cars:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  await sendCpm2Categories(sock, target || from, msg);
});

// CPM2 category picker (Back / retry target)
onButton('order:cpm2:cats', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  await sendCpm2Categories(sock, target || from, msg);
});

// CPM2 category rows — order:cpm2:cat:<categoryId>:<page>
onButton('order:cpm2:cat:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  const parts = btnId.split(':');
  const catId = parts[3];
  const page = parseInt(parts[4]) || 0;
  await sendCpm2CategoryList(sock, target || from, catId, page, msg);
});

// CPM2 → Cars → All Cars (the flat catalogue, paged)
onButton('order:cpm2:cars:all', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  await sendCpm2Section(sock, target || from, 'cars', 0, msg);
});

onButton('order:cpm2:cars:all:', async (sock, msg, from, sender, btnId) => {
  const target = from.endsWith('@g.us') ? toDmJid(sender) : from;
  const page = parseInt(btnId.split(':')[4]) || 0;
  await sendCpm2Section(sock, target || from, 'cars', page, msg);
});

onButton('order:cpm2:accounts:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const page = parseInt(btnId.split(':')[3]) || 0;
  await sendCpm2Section(sock, target, 'accounts', page, msg);
});

// Catch-all for any order:cpm2:<x> that is not a known section. The section
// Try-Again id is built as a template (order:cpm2:${section}:0), so its static
// prefix is bare 'order:cpm2:' with no handler of its own; without this the
// button-audit flags it unroutable and a stale/stray id would dead-end.
onButton('order:cpm2:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  await sendCpm2Sections(sock, target, msg);
});

// CPM2 product rows — detail + order handoff
onButton('order:cpm2item:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const productId = btnId.split(':')[2];
  await sendCpm2Item(sock, target, productId, msg);
});

// Category menus
onButton('order:cat:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const parts = btnId.split(':');
  const catId = parts[2];

  if (catId === 'premium') {
    const page = parseInt(parts[3]) || 0;
    await sendPremiumMenu(sock, target, page, msg);
  } else if (catId === 'mods') {
    await sendModsMenu(sock, target, msg);
  } else {
    await sendCategoryMenu(sock, target, catId, msg);
  }
});

// Mod sub-category menus
onButton('order:sub:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const parts = btnId.split(':');
  const subId = parts[2];
  const sub = MOD_SUBS.find(s => s.id === subId);
  if (!sub) return;

  if (sub.type === 'single') {
    // Shinny Rims — go directly to item detail
    await sendItemDetail(sock, target, sub.itemKey, msg);
  } else {
    // Headlights / Callipers — show color options
    await sendModColorMenu(sock, target, subId, msg);
  }
});

// Item detail
onButton('order:item:', async (sock, msg, from, sender, btnId) => {
  const dmTarget = from.endsWith('@g.us') ? toDmJid(sender) : from;
    // In-place fallback (2026-12-17 lockdown): a silent return reads as a dead
    // button — "Next does nothing" was exactly this. Answer in the group instead.
    const target = dmTarget || from;
  const itemId = btnId.replace('order:item:', '');
  await sendItemDetail(sock, target, itemId, msg);
});

// ── Command definition ───────────────────────────────────────
module.exports = {
  name: 'order',
  reactions: { received: '🛒', done: '🧾' },
  aliases: ['makeorder', 'shop', 'buy'],
  category: 'general',
  description: 'Browse the catalogue and order CPM products',
  usage: '.order',
  sendMainMenu, // export for start.js to use

  async execute(sock, msg, args, extra) {
    try {
      const isGroup = extra.from.endsWith('@g.us');
      if (isGroup) {
        await sock.sendMessage(extra.from, {
          text: `\u{1F4AC} _check your DMs for the catalogue._`,
        }, { quoted: msg });
        const dmJid = toDmJid(extra.sender);
        if (!dmJid) return;
        // Unblock so DMs land (same as crew application)
        try { await sock.updateBlockStatus(dmJid, 'unblock'); } catch (e) {}
        await sendMainMenu(sock, dmJid, msg);
      } else {
        await sendMainMenu(sock, extra.from, msg);
      }
    } catch (error) {
      console.error('[ORDER] command error:', error);
      extra.fail();
      await extra.reply(`❌ _${voice.openErr()} — couldn't load the catalog_`);
    }
  },
};
