const test = require('node:test');
const assert = require('node:assert/strict');
const { getActivityForMember } = require('../utils/activityMatch');

const linkedVariants = (jid) => {
  if (jid === '27830000000@s.whatsapp.net' || jid === '123456@lid') {
    return ['27830000000@s.whatsapp.net', '123456@lid'];
  }
  return [jid];
};

test('activity counts match roster phone JID to messages stored under LID', () => {
  const stats = {
    '2026-11-25': { users: { '123456@lid': 4 } },
    '2026-11-27': { users: { '27830000000@s.whatsapp.net': 2 } },
  };
  const activity = getActivityForMember(stats, '27830000000@s.whatsapp.net', linkedVariants);
  assert.equal(activity.totalMessages, 6);
  assert.equal(activity.daysActive, 2);
  assert.equal(activity.lastActive, new Date('2026-11-27').getTime());
  assert.equal(activity.firstActive, new Date('2026-11-25').getTime());
  assert.equal(activity.avgPerDay, 3);
});

test('missing stats return a safe zero-activity result', () => {
  assert.deepEqual(
    getActivityForMember(null, '27830000000@s.whatsapp.net', linkedVariants),
    { totalMessages: 0, daysActive: 0, lastActive: null, firstActive: null, avgPerDay: 0 }
  );
});
