/** ─── Command Banners ─────────────────────────────────────────────────────
 *
 * Branded image header sent before every command's text reply — the
 * WhatsApp equivalent of the Telegram bot's per-command banners.
 *
 * - DEFAULT_BANNER = utils/bot_image.jpg (already used by .menu)
 * - COMMAND_BANNERS lets you override a specific command's image
 * - Wired into handler.js: fires after permission gates pass, before the
 *   command runs. Fire-and-forget — a banner failure never delays or breaks
 *   a command.
 * - Gated by config.bannerMode (default on). Turn off with BANNER_MODE=off
 *   in the panel env.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');

const DEFAULT_BANNER = path.join(__dirname, 'bot_image.jpg');

/**
 * Per-command banner overrides. Key = command name, value = image path.
 * Anything not listed (or whose file is missing) falls back to DEFAULT_BANNER.
 *
 * Example:
 *   'ping': path.join(__dirname, 'images/ping.jpg'),
 *   'menu': path.join(__dirname, 'bot_image.jpg'),
 */
const COMMAND_BANNERS = {};

const bannerMode = () => config.bannerMode === true || config.bannerMode === 'on';

/** Resolve the banner image path for a command (default fallback). */
const getBanner = (commandName) => {
  const p = COMMAND_BANNERS[commandName];
  if (p && fs.existsSync(p)) return p;
  if (fs.existsSync(DEFAULT_BANNER)) return DEFAULT_BANNER;
  return null;
};

/**
 * Send the command's banner image with a short caption.
 * Fire-and-forget friendly — never throws to the caller.
 */
const sendBanner = async (sock, from, msg, commandName) => {
  if (!bannerMode()) return;
  const imagePath = getBanner(commandName);
  if (!imagePath) return;
  try {
    const buffer = fs.readFileSync(imagePath);
    const prefix = config.prefix || '.';
    await sock.sendMessage(from, {
      image: buffer,
      caption: `*${String(commandName).toUpperCase()}*\n_${prefix}${commandName} — .menu for the list_`,
    }, { quoted: msg });
  } catch (e) {
    // Banner is cosmetic — swallow so the command still lands.
  }
};

module.exports = { sendBanner, getBanner, bannerMode, COMMAND_BANNERS, DEFAULT_BANNER };
