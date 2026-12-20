const DAY = 86400000;
const LOCK_MS = 12 * 60 * 60 * 1000;
const MERGE_LIMIT = 3;

function beforeLock(startDate, now, helsinkiMs) {
  return helsinkiMs(startDate) > now + LOCK_MS;
}

const dayMs = day => Date.parse(day + 'T00:00:00Z');
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const nextDay = day => iso(dayMs(day) + DAY);

function canPlan(season) {
  return !!(season.livePool && season.realClock && season.roundGen &&
    (!season.includeFriendlies || season.includeAll) && [1, 2].includes(Number(season.roundWeeks)));
}

function editable(r, season, now, helsinkiMs) {
  return r.status === 'open' && Number(r.rowKey) > Number(season.currentRound ?? -1)
    && beforeLock(r.startDate, now, helsinkiMs);
}

// Always rebuild the mutable suffix from the season's original cadence.
function planSchedule(season, existing, games, now, helsinkiMs) {
  const width = Number(season.roundWeeks) * 7 * DAY;
  const first = existing.findIndex(r => editable(r, season, now, helsinkiMs));
  const prefix = first < 0 ? existing : existing.slice(0, first);
  if (existing.slice(prefix.length).some(r => !editable(r, season, now, helsinkiMs)) ||
      existing.some((r,i) => Number(r.rowKey) !== i || (i && nextDay(existing[i-1].endDate) !== r.startDate))) {
    throw new Error('Jaksojen järjestys on tarkistettava ennen muutosta.');
  }
  const start = prefix.length ? nextDay(prefix.at(-1).endDate) : season.roundStart;
  const through = games.reduce((last,g) => g.date.slice(0,10) > last ? g.date.slice(0,10) : last,
    existing.at(-1)?.endDate || '');
  const base = [];
  for (let t = dayMs(start); t <= dayMs(through); t += width) {
    if (base.length >= 100) throw new Error('Tarkista otteluohjelman päivämäärät.');
    const from = iso(t), to = iso(t + width - DAY);
    const count = games.filter(g => g.date.slice(0,10) >= from && g.date.slice(0,10) <= to).length;
    base.push({ from, to, count });
  }
  const result = prefix.slice();
  for (let i = 0; i < base.length; i++) {
    const a = base[i], b = base[i+1];
    const merge = !!b && a.count <= MERGE_LIMIT && beforeLock(a.from, now, helsinkiMs);
    const j = result.length;
    const r = { partitionKey: season.rowKey, rowKey: String(j), status: 'open', predictGameId: '',
      startDate: a.from, endDate: merge ? b.to : a.to, merged: merge };
    if (merge) i++;
    result.push(r);
  }
  return result;
}

module.exports = { canPlan, beforeLock, planSchedule };
