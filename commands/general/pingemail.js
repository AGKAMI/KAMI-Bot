/**
 * Ping Email Command — send a test email through the configured SMTP
 * Usage: .pingemail
 *
 * Owner-only, and on purpose: this is the manual test for the same
 * alertMail module the reconnect give-up path uses, so "does the bot's
 * email still work?" has a command instead of waiting for an outage.
 *
 * It deliberately goes through utils/alertMail.sendAlert() rather than
 * building its own nodemailer transport — that module already owns the
 * connection/greeting/socket timeouts, the "not configured" check, and
 * the never-throws contract. A bespoke transport here would be a second
 * copy of that logic with no timeout, which hangs the command and
 * freezes the reactions on the generating stage.
 */

const config = require('../../config');
const { voice } = require('../../utils/format');
const { sendAlert, isConfigured } = require('../../utils/alertMail');

module.exports = {
  name: 'pingemail',
  reactions: { received: '📧', done: '✉️' },
  aliases: ['emailping', 'testemail'],
  category: 'owner',
  description: 'Send a test email to the configured alert address (owner only)',
  usage: '.pingemail',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    let sent = null;
    try {
      if (!isConfigured()) {
        extra.fail();
        return extra.reply(
          `❌ ERROR\n\n` +
          `${voice.openErr()} — email isn't set up yet\n\n` +
          `Add these to the server environment or the .env file:\n` +
          `• ALERT_EMAIL_TO\n` +
          `• RESEND_API_KEY\n\n` +
          `Or use SMTP instead:\n` +
          `• SMTP_HOST\n` +
          `• SMTP_PORT\n` +
          `• SMTP_USER\n` +
          `• SMTP_PASS`
        );
      }

      const to = process.env.ALERT_EMAIL_TO;
      sent = await extra.reply(`📧 *SENDING EMAIL TEST...*`);

      const result = await sendAlert(
        `KAMI Bot — email test (${config.prefix || '.'}pingemail)`,
        [
          'This is a test from the .pingemail command.',
          '',
          'If this reached you, the down-alert email will too — the bot',
          'uses the same SMTP settings when it gives up reconnecting.',
          '',
          `Sent at: ${new Date().toISOString()}`,
        ].join('\n')
      );

      if (!result.sent) {
        // The real reason is SMTP noise ("ECONNREFUSED 64.233.184.108:465")
        // — meaningless in a WhatsApp reply and exactly the class of leak
        // this codebase removed. It goes to the panel log instead.
        console.error('[PINGEMAIL] send failed:', result.reason);
        extra.fail();
        return extra.edit(sent.key,
          `❌ ERROR\n\n` +
          `${voice.openErr()} — the email wouldn't go through\n\n` +
          `Check the SMTP settings on the server.\n` +
          `The reason is in the bot's console log.`
        );
      }

      await extra.edit(sent.key,
        `✅ SUCCESS\n\n` +
        `📧 *EMAIL SENT*\n\n` +
        `*To:* ${to}\n` +
        `*Via:* ${result.via === 'resend-api' ? 'HTTPS API (Resend)' : `SMTP port ${result.port}`}\n` +
        `*Subject:* KAMI Bot — email test\n` +
        `*Sent:* ${new Date().toISOString()}\n\n` +
        `_Check your inbox — and spam if it's not there_`
      );
    } catch (error) {
      console.error('[PINGEMAIL] error:', error);
      extra.fail();
      const text =
        `❌ ERROR\n\n` +
        `${voice.openErr()} — something went wrong sending that email`;
      if (sent && sent.key) await extra.edit(sent.key, text).catch(() => {});
      else await extra.reply(text);
    }
  },
};
