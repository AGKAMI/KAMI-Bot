/**
 * alertMail — email the owner when the bot gives up reconnecting.
 *
 * Triggered from index.js when consecutive reconnect attempts hit
 * MAX_RECONNECT_ATTEMPTS. Deliberately fails soft: this bot must never
 * die, or hang, because an email could not be sent. If SMTP is not
 * configured, or the send fails/times out, the caller's log message is
 * the alert — it just does not reach an inbox.
 *
 * Configuration (env / .env — none of it is required):
 *   ALERT_EMAIL_TO      where the alert goes        (e.g. you@gmail.com)
 *   ALERT_EMAIL_FROM    from: address               (defaults to TO)
 *   SMTP_HOST           e.g. smtp.gmail.com
 *   SMTP_PORT           465 (SSL) or 587 (STARTTLS)
 *   SMTP_USER           the mailbox login
 *   SMTP_PASS           the mailbox password / app password
 *
 * A Gmail App Password is the easiest setup: Google Account → Security →
 * 2-Step Verification → App passwords → "Mail". Do NOT use the normal
 * account password — Google rejects it.
 */

const SEND_TIMEOUT_MS = 20000;

let _transport = null;
let _tried = false;

function isConfigured() {
  return !!(process.env.ALERT_EMAIL_TO && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransport() {
  if (_tried) return _transport;
  _tried = true;
  try {
    const nodemailer = require('nodemailer');
    const port = Number(process.env.SMTP_PORT || 465);
    _transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      // 465 is implicit TLS; 587 (and anything else) upgrades via STARTTLS.
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: SEND_TIMEOUT_MS,
    });
  } catch (e) {
    // nodemailer not installed, or an unreachable SMTP host — stay silent.
    _transport = null;
  }
  return _transport;
}

/**
 * Send a plain-text alert. Never throws, never hangs longer than
 * SEND_TIMEOUT_MS.
 * @returns {Promise<{sent: boolean, reason?: string}>}
 */
async function sendAlert(subject, body) {
  if (!isConfigured()) return { sent: false, reason: 'SMTP/ALERT_EMAIL_TO not configured' };
  const transport = getTransport();
  if (!transport) return { sent: false, reason: 'transport unavailable (nodemailer missing?)' };

  try {
    await transport.sendMail({
      from: process.env.ALERT_EMAIL_FROM || process.env.ALERT_EMAIL_TO,
      to: process.env.ALERT_EMAIL_TO,
      subject,
      text: body,
    });
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: e && e.message };
  }
}

/** The bot-down message. Plain text, no HTML, so it renders anywhere. */
function downBody({ attempts, lastError, lastTag, when }) {
  // The container runs UTC, so label the timestamp honestly — a SAST-claimed
  // time that is actually UTC is worse than no time at all.
  let stamp;
  try { stamp = require('./sast').stamp(when || Date.now()); } catch (e) { stamp = new Date(when || Date.now()).toISOString(); }
  return [
    'KAMI Bot could not reconnect to WhatsApp and has STOPPED retrying.',
    '',
    '  Attempts made : ' + attempts,
    '  Last error    : ' + (lastError || 'unknown'),
    '  Failure kind  : ' + (lastTag || 'unknown'),
    '  Time (SAST)   : ' + stamp,
    '',
    'The bot is parked — it will not try again on its own.',
    'Check it on the server (bot-hosting panel), then restart it.',
    '',
    'If the session was cleared it needs a fresh QR pairing; if the session',
    'is intact this is usually a network block or WhatsApp refusing the',
    'connection, and a restart is enough.',
    '',
    'Full history: database/connectionLog.log in the project folder.',
  ].join('\n');
}

module.exports = { sendAlert, downBody, isConfigured };