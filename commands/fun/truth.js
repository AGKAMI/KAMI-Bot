/**
 * Truth — offline-friendly random truth questions.
 *
 * Keep this command local: the old aggregate scraper import eagerly started
 * unrelated network requests at module load, which broke command discovery
 * and tests when an optional data source was unreachable.
 */

const config = require('../../config');
const { voice } = require('../../utils/format');
const { sendButtons } = require('../../utils/buttonHelper');

const QUESTIONS = [
  'What is the silliest thing you have ever done to impress someone?',
  'What is a small lie you tell more often than you should?',
  'What is the most embarrassing song in your playlist?',
  'What is something you pretend to understand but actually do not?',
  'What is the weirdest thing you have searched for online?',
  'What is the most childish thing you still enjoy?',
  'What is a secret talent most people here do not know about?',
  'What is the longest you have gone without replying to a message?',
  'What is the funniest reason you have been late?',
  'What is one trend you secretly liked?',
  'What is the strangest food combination you enjoy?',
  'What is something you would buy first if you won the lottery?',
  'What is the most awkward compliment you have received?',
  'What is a harmless habit you would be embarrassed to explain?',
  'What is the funniest misunderstanding you have had with someone?',
  'What is the last thing you changed your mind about?',
  'What is one thing you are glad your family does not know?',
  'What is the worst haircut you have ever had?',
  'What is a movie you love even though everyone else dislikes it?',
  'What is the most unusual nickname you have ever had?',
  'What is something you have done just because you were bored?',
  'What is a popular food you cannot stand?',
  'What is the most ridiculous thing you have cried about?',
  'What is one thing you would do if you were invisible for a day?',
  'What is the funniest message you have sent to the wrong person?',
];

function randomQuestion(random = Math.random) {
  return QUESTIONS[Math.floor(random() * QUESTIONS.length)];
}

module.exports = {
  name: 'truth',
  reactions: { received: '🤥', done: '🤞' },
  aliases: [],
  category: 'fun',
  description: 'Get a random truth question, lekke',
  usage: 'truth',
  _internals: { QUESTIONS, randomQuestion },
  execute: async (sock, msg, args, extra) => {
    try {
      const question = randomQuestion();
      await sendButtons(sock, extra.from, {
        text: question,
        footer: config.botName || 'KAMI Bot',
        buttons: [{ id: 'again:truth', text: '🔁 Another truth' }],
      }, msg);
    } catch (error) {
      console.error('Truth Error:', error);
      extra.fail();
      await extra.reply(`❌ _${voice.openErr()} — try again_`);
    }
  },
};
