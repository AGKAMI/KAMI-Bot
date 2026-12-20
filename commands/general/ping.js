/**
 * Ping Command - Check bot response time OR send email ping (Owner Only extension)
 */

const { bold, italic, pick, SLANG, voice } = require('../../utils/format');
const config = require('../../config');

module.exports = {
  name: 'ping',
  reactions: { received: '🏓', done: '🟢' }, // 📧 for email extension
  aliases: ['p'],
  category: 'general',
  description: 'Check bot response time. Extension: .ping email (Owner Only)',
  usage: '.ping [email]',
  
  async execute(sock, msg, args, extra) {
    try {
      // EXTENSION: !ping email (Owner Only)
      const sub = (args[0] || '').toLowerCase();
      if (sub === 'email') {
        // Check owner (extra.isOwner is standard in KAMI-Bot handler)
        if (!extra || !extra.isOwner) {
          extra.fail();
          return extra.reply(
            `❌ *ERROR*\n\n` +
            `This extension is for owners only.\n\n` +
            `> 💡 *Try:* Ask the owner to run it.\n` +
            `> *Example:* .ping email (Owner only)`
          );
        }

        // Owner triggered !ping email
        await extra.reply(`📧 *EMAIL PING TEST*\n⏳ Sending test email...`);
        
        const to = process.env.ALERT_EMAIL_TO;
        const when = new Date().toISOString();
        const lines = [
          'KAMI Bot Email Ping Test (Extension: .ping email)',
          '',
          `Time: ${when}`,
          `Sender: ${config.ownerName || 'AG KAMI'} (via KAMI Bot)`,
          `Test message: The ping email extension was triggered successfully from WhatsApp.`,
          '',
          '— KAMI Bot testing system',
        ];
        const text = lines.join('\n');

        if (!process.env.ALERT_EMAIL_TO || !process.env.SMTP_HOST) {
          console.error(`[PING EMAIL EXT] Email not configured (need ALERT_EMAIL_TO + SMTP_HOST)`);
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
          subject: 'KAMI Bot Email Ping Test (Extension) — Success',
          text,
        });

        await extra.reply(
          `✉️ *SUCCESS*\n\n` +
          `Ping email sent successfully to ${to}!\n\n` +
          `> 💡 *Try:* Check your inbox for the subject "KAMI Bot Email Ping Test (Extension) — Success"\n` +
          `> *Example:* If you don't see it, check spam or SMTP logs.`
        );
        return; // Exit after email
      }

      // ORIGINAL: .ping (Response time)
      const start = Date.now();
      const sent = await extra.reply(`🏓 *PINGING...*`);
      const end = Date.now();
      
      const responseTime = end - start;
      
      let status = '🟢';
      let quality = 'Excellent';
      if (responseTime > 200) { status = '🟡'; quality = 'Good'; }
      if (responseTime > 500) { status = '🟠'; quality = 'Fair'; }
      if (responseTime > 1000) { status = '🔴'; quality = 'Poor'; }
      
      const text = [
        `✅ *PONG!*`,
        ``,
        `${status} *Status:* Online`,
        `⚡ *Response:* ${responseTime}ms`,
        `📊 *Quality:* ${quality}`,
        ``,
        `⏱️ _Tested just now_`
      ].join('\n');
      
      await sock.sendMessage(extra.from, {
        text: text,
        edit: sent.key
      });
      
    } catch (error) {
      console.error('[PING] Error:', error);
      extra.fail();
      await extra.reply(`❌ *ERROR*\n💡 Something went wrong — try again`);
    }
  },
};
