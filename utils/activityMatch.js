/** Aggregate daily group stats for a member across PN/LID JID variants. */
function getActivityForMember(groupStats, memberJid, buildComparableIds = value => [value]) {
  if (!groupStats || typeof groupStats !== 'object' || !memberJid) {
    return { totalMessages: 0, daysActive: 0, lastActive: null, firstActive: null, avgPerDay: 0 };
  }

  const memberIds = new Set([memberJid, ...buildComparableIds(memberJid)].filter(Boolean));
  const variantCache = new Map();
  const variantsFor = (jid) => {
    if (!variantCache.has(jid)) {
      variantCache.set(jid, new Set([jid, ...buildComparableIds(jid)].filter(Boolean)));
    }
    return variantCache.get(jid);
  };

  let totalMessages = 0;
  let daysActive = 0;
  let lastActive = null;
  let firstActive = null;

  for (const [date, dayData] of Object.entries(groupStats)) {
    const users = dayData?.users;
    if (!users || typeof users !== 'object') continue;

    let dayCount = 0;
    for (const [userJid, count] of Object.entries(users)) {
      const userIds = variantsFor(userJid);
      if ([...userIds].some(id => memberIds.has(id))) {
        dayCount += Number(count) || 0;
      }
    }
    if (dayCount <= 0) continue;

    totalMessages += dayCount;
    daysActive++;
    const dateTs = new Date(date).getTime();
    if (!Number.isFinite(dateTs)) continue;
    if (lastActive === null || dateTs > lastActive) lastActive = dateTs;
    if (firstActive === null || dateTs < firstActive) firstActive = dateTs;
  }

  const avgPerDay = daysActive > 0 ? Number((totalMessages / daysActive).toFixed(1)) : 0;
  return { totalMessages, daysActive, lastActive, firstActive, avgPerDay };
}

module.exports = { getActivityForMember };
