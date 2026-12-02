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

// Ports to try, in order. Game/VPS hosts routinely block outbound SMTP —
// bot-hosting.net refused port 465 with ECONNREFUSED while every other
// outbound connection worked — so the configured port is only the FIRST
// candidate, not the only one. Trying 587 then 25 means a single
// `!pingemail` discovers which port (if any) the host allows.
const FALLBACK_PORTS = [587, 25];

function isConfigured() {
  return !!(process.env.ALERT_EMAIL_TO && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

// Candidate ports: the configured one first, then the fallbacks (deduped).
function candidatePorts() {
  const primary = Number(process.env.SMTP_PORT || 465);
  const out = [primary];
  for (const p of FALLBACK_PORTS) if (!out.includes(p)) out.push(p);
  return out;
}

// The first port that actually completes a send wins, and is remembered so
// later alerts skip straight to it instead of re-probing every time.
let _workingPort = null;

function makeTransport(port) {
  const nodemailer = require('nodemailer');
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    // 465 is implicit TLS; 587 and 25 upgrade via STARTTLS.
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: SEND_TIMEOUT_MS,
  });
}

/**
 * Send a plain-text alert. Never throws, never hangs longer than
 * SEND_TIMEOUT_MS per port attempted.
 * @returns {Promise<{sent: boolean, reason?: string, port?: number}>}
 */
async function sendAlert(subject, body) {
  if (!isConfigured()) return { sent: false, reason: 'SMTP/ALERT_EMAIL_TO not configured' };

  const mail = {
    from: process.env.ALERT_EMAIL_FROM || process.env.ALERT_EMAIL_TO,
    to: process.env.ALERT_EMAIL_TO,
    subject,
    text: body,
  };

  // Once a port has worked, go straight to it — re-probing on every alert
  // would mean a blocked first port delays every down notification.
  const ports = _workingPort ? [_workingPort] : candidatePorts();
  let lastReason = 'no port attempted';

  for (const port of ports) {
    let transport;
    try {
      transport = makeTransport(port);
    } catch (e) {
      lastReason = `port ${port}: ${e && e.message}`;
      continue;
    }
    try {
      await transport.sendMail(mail);
      _workingPort = port;
      return { sent: true, port };
    } catch (e) {
      lastReason = `port ${port}: ${e && (e.code || e.message)}`;
    } finally {
      try { transport.close(); } catch (e) { /* already closed */ }
    }
  }
  return { sent: false, reason: lastReason };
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