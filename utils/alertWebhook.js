/**
 * alertWebhook — push the "bot is down" alert to a webhook.
 *
 * Same trigger and the same fail-soft contract as utils/alertMail: called
 * from index.js when consecutive reconnect attempts hit
 * MAX_RECONNECT_ATTEMPTS. Never throws, never hangs.
 *
 * Why this exists: bot-hosting.net blocks outbound SMTP (465 refused,
 * 587 and 25 both time out), so email cannot be delivered from the
 * server. A webhook is a single HTTPS POST on 443 — the same port
 * WhatsApp and npm already use successfully — so it works where SMTP
 * cannot, and needs no domain, DNS or API approval.
 *
 * Configuration (env / .env — not required):
 *   ALERT_WEBHOOK_URL   the full webhook URL
 *
 * Supported, autodetected from the URL:
 *   Discord   https://discord.com/api/webhooks/...   -> {content}
 *   Slack     https://hooks.slack.com/services/...   -> {text}
 *   Telegram  https://api.telegram.org/bot<token>/sendMessage
 *             (needs chat_id in the URL query string)
 *
 * Both `content` and `text` are sent for the generic case: Discord reads
 * one and ignores the other, Slack the reverse. That keeps this to a
 * single code path instead of a per-platform branch.
 */

const SEND_TIMEOUT_MS = 15000;
// Discord rejects bodies over 2000 chars; stay clear of it.
const MAX_LEN = 1900;

function isConfigured() {
  const url = process.env.ALERT_WEBHOOK_URL || '';
  return /^https?:\/\//.test(url.trim());
}

function buildPayload(url, text) {
  const body = text.length > MAX_LEN ? text.slice(0, MAX_LEN - 20) + '\n…(truncated)' : text;

  if (url.includes('api.telegram.org')) {
    // Telegram needs the chat id; it rides in the URL the API gives you.
    let chatId = '';
    try { chatId = new URL(url).searchParams.get('chat_id') || ''; } catch (e) { /* malformed URL */ }
    if (!chatId) throw new Error('Telegram webhook URL needs ?chat_id=…');
    return { chat_id: chatId, text: body, disable_web_page_preview: true };
  }

  return { content: body, text: body };
}

/**
 * Post the alert. Never throws.
 * @returns {Promise<{sent: boolean, reason?: string}>}
 */
async function sendWebhook(text) {
  const url = (process.env.ALERT_WEBHOOK_URL || '').trim();
  if (!isConfigured()) return { sent: false, reason: 'ALERT_WEBHOOK_URL not configured' };

  let payload;
  try {
    payload = buildPayload(url, text);
  } catch (e) {
    return { sent: false, reason: e && e.message };
  }

  try {
    const axios = require('axios');
    const res = await axios.post(url, payload, {
      timeout: SEND_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
      // A webhook that answers with HTML is still an error to us.
      validateStatus: (s) => s >= 200 && s < 300,
    });
    return { sent: true, status: res.status };
  } catch (e) {
    // Telegram and Slack both answer a rejected request with a JSON body
    // explaining the rejection ("chat not found", "invalid_token",
    // "method not found"). Status code alone is useless for debugging, so
    // carry the server's own description through.
    let detail = '';
    const data = e && e.response && e.response.data;
    if (data) {
      if (typeof data === 'string') detail = data.slice(0, 300);
      else detail = String(data.description || data.error || data.message || '').slice(0, 300);
    }
    const code = e && e.response
      ? `HTTP ${e.response.status}${detail ? ` — ${detail}` : ''}`
      : (e && e.code) || (e && e.message) || 'unknown';
    return { sent: false, reason: code };
  }
}

/** The bot-down message. Plain text, no markdown — it must read in any client. */
function downBody({ attempts, lastError, lastTag, when }) {
  let stamp;
  try { stamp = require('./sast').stamp(when || Date.now()); } catch (e) { stamp = new Date(when || Date.now()).toISOString(); }
  return [
    'KAMI BOT IS DOWN',
    '',
    `WhatsApp would not reconnect after ${attempts} attempts, so the bot has stopped retrying.`,
    '',
    `Last error  : ${lastError || 'unknown'}`,
    `Failure kind: ${lastTag || 'unknown'}`,
    `Time (SAST) : ${stamp}`,
    '',
    'Check it on the server and restart it.',
  ].join('\n');
}

module.exports = { sendWebhook, downBody, isConfigured };