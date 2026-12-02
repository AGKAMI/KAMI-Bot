/**
 * Ping Email Command - Send an email ping test (Owner Only)
 */

const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const { sendDownAlert } = require('../../utils/alertEmail');
const config = require('../../config');

module.exports = {
  name: 'pingemail',
  reactions: { received: '📧', done: '✉️' },
  aliases: ['emailping', 'testemail'],
  category: 'owner',
  description: 'Send an email ping test to the configured owner email (Owner Only)',
  usage: '.pingemail email',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    try {
      // The command name is already pingemail, but we can also accept "email" as an argument for extensions
      const sub = (args[0] || '').toLowerCase();
      
      // Extension: allow !pingemail or !pingemail email
      // The prompt said "creat an email testing command for ping, !ping email"
      // To keep the original !ping intact AND add the extension !ping email, 
      // we can use aliases or handle it in the original ping.js OR create pingemail.js.
      // Since I restored ping.js, I will add the logic to ping.js to handle "email" 
      // OR keep them separate. The user said "creat a new one like it...and extentions".
      // "like it" = like the original ping command (response time, etc) but for email.
      // "extensions" = !ping email.
      
      // Let's make pingemail.js the new one, and also support the extension logic.
      
      const to = process.env.ALERT_EMAIL_TO;
      const when = new Date().toISOString();
      const lines = [
        'KAMI Bot Email Ping Test',
        '',
        `Time: ${when}`,
        `Sender: ${config.ownerName || 'AG KAMI'} (via KAMI Bot)`,
        `Test message: The ping email command was triggered successfully from WhatsApp.`,
        `Extension used: ${sub || 'default'}`,
        '',
        '— KAMI Bot testing system',
      ];
      const text = lines.join('\n');

      if (!process.env.ALERT_EMAIL_TO || !process.env.SMTP_HOST) {
        console.error(`[PING EMAIL] Email not configured (need ALERT_EMAIL_TO + SMTP_HOST)`);
        await extra.reply(
          `❌ *ERROR*\\n\\n` +
          `Email configuration missing (ALERT_EMAIL_TO or SMTP_HOST).\\n\\n` +
          `> 💡 *Try:* Configure the email environment variables in the panel.\\n` +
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
        subject: 'KAMI Bot Email Ping Test — Success',
        text,
      });

      await extra.reply(
        `✉️ *SUCCESS*\\n\\n` +
        `Ping email sent successfully to ${to}!\\n\\n` +
        `> 💡 *Try:* Check your inbox for the subject \"KAMI Bot Email Ping Test — Success\"\\n` +
        `> *Example:* If you don't see it, check spam or SMTP logs.`
      );

    } catch (error) {
      console.error('[PING EMAIL] Error:', error);
      extra.fail();
      await extra.reply(
        `❌ *ERROR*\\n\\n` +
        `Failed to send ping email: ${error.message}\\n\\n` +
        `> 💡 *Try:* Check SMTP credentials and server connectivity.\\n` +
        `> *Example:* Restart the bot after updating .env vars.`
      );
    }
  },
};
