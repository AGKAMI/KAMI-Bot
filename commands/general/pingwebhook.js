/**
 * Ping Webhook Command — send a test message to the configured webhook
 * Usage: .pingwebhook
 *
 * Owner-only, and deliberately mirrors .pingemail: this is the manual test
 * for the same alertWebhook module the reconnect give-up path uses, so
 * "does the bot's down-alert still get through?" has a command instead of
 * waiting for an outage to find out.
 */

const { voice } = require('../../utils/format');
const { sendWebhook, isConfigured } = require('../../utils/alertWebhook');

module.exports = {
  name: 'pingwebhook',
  reactions: { received: '🔔', done: '✅' },
  aliases: ['webhooktest', 'testwebhook'],
  category: 'owner',
  description: 'Send a test message to the configured down-alert webhook (owner only)',
  usage: '.pingwebhook',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    let sent = null;
    try {
      if (!isConfigured()) {
        extra.fail();
        return extra.reply(
          `❌ ERROR\n\n` +
          `${voice.openErr()} — no webhook is set up yet\n\n` +
          `Add ALERT_WEBHOOK_URL to the server environment or the .env file.\n\n` +
          `Works with:\n` +
          `• Discord — Channel Settings → Integrations → Webhooks\n` +
          `• Slack — Incoming Webhooks\n` +
          `• Telegram — BotFather → /newbot → sendMessage URL with ?chat_id=`
        );
      }

      sent = await extra.reply(`🔔 *SENDING WEBHOOK TEST...*`);

      const result = await sendWebhook(
        [
          'KAMI BOT — WEBHOOK TEST',
          '',
          'This is a test from the .pingwebhook command.',
          'If it arrived, the down-alert will too — the bot uses this same',
          'webhook when it gives up reconnecting.',
          '',
          `Sent at: ${new Date().toISOString()}`,
        ].join('\n')
      );

      if (!result.sent) {
        console.error('[PINGWEBHOOK] send failed:', result.reason);
        extra.fail();
        return extra.edit(sent.key,
          `❌ ERROR\n\n` +
          `${voice.openErr()} — the webhook wouldn't take it\n\n` +
          `Check the URL on the server.\n` +
          `The reason is in the bot's console log.`
        );
      }

      await extra.edit(sent.key,
        `✅ SUCCESS\n\n` +
        `🔔 *WEBHOOK DELIVERED*\n\n` +
        `*HTTP:* ${result.status}\n` +
        `*Sent:* ${new Date().toISOString()}\n\n` +
        `_Check the channel — and that the bot isn't muted there_`
      );
    } catch (error) {
      console.error('[PINGWEBHOOK] error:', error);
      extra.fail();
      const text =
        `❌ ERROR\n\n` +
        `${voice.openErr()} — something went wrong sending that`;
      if (sent && sent.key) await extra.edit(sent.key, text).catch(() => {});
      else await extra.reply(text);
    }
  },
};