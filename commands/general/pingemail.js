/**
 * Ping Email Command - Send an email ping test (Owner Only)
 */

const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const config = require('../../config');

module.exports = {
  name: 'pingemail',
  reactions: { received: '📧', done: '✉️' },
  aliases: ['emailping', 'testemail'],
  category: 'owner',
  description: 'Send an email ping test to the configured owner email (Owner Only)',
  usage: '.pingemail',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    try {
      const to = process.env.ALERT_EMAIL_TO;
      const when = new Date().toISOString();
      const lines = [
        'KAMI Bot Email Ping Test (Command: .pingemail)',
        '',
        `Time: ${when}`,
        `Sender: ${config.ownerName || 'AG KAMI'} (via KAMI Bot)`,
        `Test message: The ping email command was triggered successfully from WhatsApp.`,
        '',
        '— KAMI Bot testing system',
      ];
      const text = lines.join('\n');

      if (!process.env.ALERT_EMAIL_TO || !process.env.SMTP_HOST) {
        console.error(`[PING EMAIL CMD] Email not configured (need ALERT_EMAIL_TO + SMTP_HOST)`);
        await extra.reply(
          `❌ *ERROR*\n\n` +
          `Email configuration missing (ALERT_EMAIL_TO or SMTP_HOST).\n\n` +
          `> 💡 *Try:* Configure the email environment variables in the panel.\n` +
          `> *Example:* ALERT_EMAIL_TO=your@email.com, SMTP_HOST=smtp.gmail.com`
        );
        return;
      }

      const nm = require('nodemailer');
      const port = parseInt(process.env.SMTP_PORT || '587', 10);
      const transport = nm.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: port === 465,
        auth: process.env.SMTP_USER
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
          : undefined,
      });

      await transport.sendMail({
        from: process.env.ALERT_EMAIL_FROM || process.env.SMTP_USER || 'kami-bot@localhost',
        to,
        subject: 'KAMI Bot Email Ping Test (Command) — Success',
        text,
      });

      await extra.reply(
        `✉️ *SUCCESS*\n\n` +
        `Ping email sent successfully to ${to}!\n\n` +
        `> 💡 *Try:* Check your inbox for the subject "KAMI Bot Email Ping Test (Command) — Success"\n` +
        `> *Example:* If you don't see it, check spam or SMTP logs.`
      );

    } catch (error) {
      console.error('[PING EMAIL CMD] Error:', error);
      extra.fail();
      await extra.reply(
        `❌ *ERROR*\n\n` +
        `Failed to send ping email: ${error.message}\n\n` +
        `> 💡 *Try:* Check SMTP credentials and server connectivity.\n` +
        `> *Example:* Restart the bot after updating .env vars.`
      );
    }
  },
};
