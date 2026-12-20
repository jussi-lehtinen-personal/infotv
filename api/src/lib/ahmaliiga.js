const crypto = require('crypto');
const { getEntity, upsertEntity, insertEntity, deleteEntity, listByPartition, listEntities, transact, updateEntityIfMatch } = require('./tables');
const { avatarUrl } = require('./blob');
const { canPlan, editable, planSchedule } = require('./roundSchedule');
const { workerGet } = require('./worker');
const { computeRoundPoints, teamKey, isPlayerEligible } = require('./roundResults');
const { posName, SCORING } = require('./scoring');
const { sendPush } = require('./push');
const { envAdminIds } = require('./admin');
const { pageProps: jopoxPageProps } = require('./jopoxSite');

// Ahmaliiga data access + LOCKED economy constants. Mirrors tools/lib/model.js CFG
// (numbers locked — see docs/ahmaliiga-plan.md). M0 scope: season/rounds/cards +
// seed loader + reads. Scoring/settlement land in M2.

// ===== Time + "played" helpers =====
// tulospalvelu game times ("YYYY-MM-DD HH:mm") are Europe/Helsinki WALL-CLOCK. Node on
// Azure runs in UTC, so a bare `new Date("2026-08-15T17:30")` reads that wall-clock as
// UTC → the kickoff instant lands 2–3 h early (the Helsinki offset). Parse it in the
// Helsinki zone instead, honouring DST. Date-only strings → local midnight.
function helsinkiOffsetMinutes(utcMs) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Helsinki', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const part of dtf.formatToParts(new Date(utcMs))) p[part.type] = part.value;
  const h = p.hour === '24' ? 0 : Number(p.hour); // some engines emit "24" for midnight
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, h, +p.minute, +p.second);
  return Math.round((asUTC - utcMs) / 60000); // e.g. 180 for +3h (summer), 120 winter
}
function helsinkiMs(dateStr) {
  const m = String(dateStr || '').match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return NaN;
  const [, y, mo, d, hh = '0', mi = '0'] = m;
  const guess = Date.UTC(+y, +mo - 1, +d, +hh, +mi); // wall-clock read as UTC …
  return guess - helsinkiOffsetMinutes(guess) * 60000; // … corrected to the real instant
}
// Today's date in Helsinki (YYYY-MM-DD). NOT `new Date().toISOString()` — that is the UTC
// calendar day, which lags Helsinki by the offset for the first 2–3 h of every local day.
// The league runs on Finnish calendar days, so round windows must be compared in this zone.
function helsinkiToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Helsinki' }).format(new Date());
}
// A game has a RESULT to score/show ⟺ tulospalvelu returns actual goals. Scheduled games
// come back 0-0 (finished 0), so goals-present is NOT the signal — sync nulls the goals
// of unplayed games, so `homeGoals == null` reliably means "no result yet" again.
const hasResult = (g) => g && g.homeGoals != null && g.awayGoals != null;
// Has a game's kickoff moment passed? Sim (day-granular) → day ≤ simDate; live → Helsinki
// kickoff ≤ now. Used for the rolling lineup lock (freeze at kickoff, before any result).
function kickedOff(g, simDate) {
  const day = String((g && g.date) || '').slice(0, 10);
  return simDate ? (!!day && day <= simDate) : (helsinkiMs(g && g.date) <= Date.now());
}

const ECON = {
  budget: 120,
  squadSize: 5,
  minTeams: 2, // v2 (2026-07-19): THE squad rule — a full squad must hold ≥2 team cards (2 team slots + 3 flex). Enforced in saveSquad.
  maxPlayers: 3, // = squadSize − minTeams (the SAME rule, expressed as a player cap). Used by the bot builder + tools/model; saveSquad enforces minTeams, not this.
  transfersPerRound: 5, // 2026-07-29: 2→5, reward the more active manager (more free swaps/round)
  transferPenalty: 5, // points lost per extra transfer beyond the free allowance
  // Team price tiers, highest → lowest, assigned by form quintile (even buckets).
  // v2 (2026-07-19): raised + spread by quality [50..10] (was [30..10]). The first
  // test showed teams were too cheap + flat → priced by real strength now. Floor 10 =
  // the weakest team is always an affordable filler. Backtest (backtest-v2.js): floor
  // buyable, cheapest-5=90≤120, 2 top teams + 3 cheap = 140>120 (dream deck stays hard).
  band: [50, 40, 30, 20, 10],
  // Player/goalie tiers (2026-07-17): wide 75→10 with a long cheap tail via a steep
  // bucket skew (playerSkew) → a few elite + many cheap "finds". No-form → mid tier.
  playerBand: [75, 60, 45, 35, 25, 15, 10],
  playerSkew: 2.0, // >1 = few players in the top tiers, long cheap tail
  priceStepCap: 15, // v2 (2026-07-19): 10→15, faster "stock-market" price moves (weekly rounds also reband 2× as often)
  absentDecay: 5, // coins a player/goalie card bleeds per jakso it plays NO game while its team did play (injured/quit → settle toward the ⌊10⌋ filler tier over a few rounds; see settleRound)
  predict: { winner: 3, margin: 7, exact: 20 }, // v2.1 (2026-07-22): 3/5/8 → 3/7/20 from first-test data. Exact was rare (~12%) but underpaid; steeper gradient makes margin/exact the skill payoff (read the table) while a correct winner still rewards. ~13% of points for a perfect predictor, far under the 26% "dominates" case.
};

const T = {
  season: 'AhmaliigaSeason',
  rounds: 'AhmaliigaRounds',
  cards: 'AhmaliigaCards',
  cardHistory: 'AhmaliigaCardHistory',
  managers: 'AhmaliigaManagers',
  squads: 'AhmaliigaSquads',
  lineups: 'AhmaliigaLineups',
  predictions: 'AhmaliigaPredictions',
  scores: 'AhmaliigaScores',
  seasonScores: 'AhmaliigaSeasonScores',
  results: 'AhmaliigaResults',
  games: 'AhmaliigaGames',
  messages: 'AhmaliigaMessages',
  vouchers: 'AhmaliigaVouchers',
  squadLog: 'AhmaliigaSquadLog', // append-only audit of squad edits (transfer disputes + analytics)
  rosters: 'AhmaliigaRosters', // team kokoonpano accumulated from game-report rosters (getrosters) at settlement
  notifyLog: 'AhmaliigaNotifyLog', // durable "already notified" markers (survive in-app clear) → reminders never re-emit/re-push
  gameData: 'AhmaliigaGameData', // generic per-game snapshot store (PK=season, RK=gameId). Fields written by MERGE so independent concerns coexist. Today: `pos` = frozen defender-bonus position (locked when a game is first played). Extensible.
};

// A 400-class error the endpoints surface as a user-facing validation message.
function badRequest(msg) { return Object.assign(new Error(msg), { code: 400 }); }

// Launch gate: while now < season.startAt, ONLY env-admins (the operators) may enter/
// mutate — everyone else is blocked so no player joins before the public open. No startAt
// or past it → open to all. Enforced on the mutating endpoints (join/squad/prediction);
// the client mirrors it (AhmaliigaLayout shows a "coming soon" screen to non-admins).
function assertGameOpen(season, userId) {
  if (!season || !season.startAt) return;
  if (Date.now() >= new Date(season.startAt).getTime()) return;
  if (userId && envAdminIds().includes(userId)) return;
  throw badRequest('Ahmaliiga ei ole vielä auki — peli avautuu myöhemmin.');
}

// The active season row (PK='season', one row per seasonId, `active` flag).
async function getActiveSeason() {
  const rows = await listByPartition(T.season, 'season');
  return rows.find((r) => r.active) || null;
}

async function getCards(seasonId) {
  return listByPartition(T.cards, seasonId);
}

// The physical rounds table was renamed AhmaliigaJaksot → AhmaliigaRounds. This
// one-time lazy migration copies a season's rows into the new table on first read
// if they aren't there yet, then the legacy table is never consulted again. Safe
// to remove once every environment has been read at least once.
const LEGACY_ROUNDS_TABLE = 'AhmaliigaJaksot';

async function getRounds(seasonId) {
  let rows = await listByPartition(T.rounds, seasonId);
  if (!rows.length) {
    const legacy = await listByPartition(LEGACY_ROUNDS_TABLE, seasonId).catch(() => []);
    if (legacy.length) {
      await upsertBatch(T.rounds, legacy.map(({ etag, timestamp, ...r }) => r));
      rows = await listByPartition(T.rounds, seasonId);
    }
  }
  return rows.sort((a, b) => Number(a.rowKey) - Number(b.rowKey));
}

// Which round is "now" by date; clamp to [first, last] outside the season window.
function currentRoundNo(rounds, now = new Date()) {
  if (!rounds.length) return 0;
  const today = now.toISOString().slice(0, 10);
  const inWindow = rounds.find((j) => j.startDate <= today && today <= j.endDate);
  if (inWindow) return Number(inWindow.rowKey);
  if (today < rounds[0].startDate) return Number(rounds[0].rowKey);
  return Number(rounds[rounds.length - 1].rowKey);
}

// The current round: the admin-advanced pointer (sim/replay), else by date.
function activeRoundNo(season, rounds) {
  // The admin-advanced round pointer (sim/replay); settlement moves it forward.
  const cur = season && season.currentRound != null && season.currentRound !== '' ? season.currentRound : null;
  if (cur != null) return Number(cur);
  return currentRoundNo(rounds);
}

// Upsert many same-partition entities in ≤100-row transactional batches. De-duplicated by
// rowKey (last wins): a transaction REJECTS a batch that touches the same row twice, and one
// duplicate would take the whole 100-row chunk down with it.
async function upsertBatch(table, entities) {
  const byKey = new Map();
  for (const e of entities) byKey.set(`${e.partitionKey}|${e.rowKey}`, e);
  const rows = [...byKey.values()];
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100).map((e) => ['upsert', e, 'Replace']);
    if (chunk.length) await transact(table, chunk);
  }
}

// Run `fn` over items in parallel, chunked to avoid hammering the service.
async function inChunks(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

// Generate contiguous round windows from a start date + cadence (F2.6). Pure. Round
// n = [start + n*weeks, start + (n+1)*weeks - 1 day]. Used to create a real season's
// schedule instead of seeding it (you can't know the exact fixtures up front).
function buildRoundWindows(startDate, weeks, count) {
  const wk = Math.max(1, Number(weeks) || 2);
  const ms = wk * 7 * 86400000;
  const start = new Date(startDate + 'T00:00:00Z').getTime();
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  return Array.from({ length: Math.max(0, Number(count) || 0) }, (_, n) => ({
    no: n,
    startDate: iso(start + n * ms),
    endDate: iso(start + (n + 1) * ms - 86400000),
  }));
}

// Load a generated seed (tools/gen-cards.js output) into Table Storage:
// Season + Rounds + Cards + round-0 CardHistory snapshot. Idempotent (upserts).
async function seedSeason(seed) {
  const seasonId = String(seed.season);

  // Rounds are EITHER explicit (replay seed: gen-cards derives them from historical
  // fixtures) OR generated from a start+cadence config (real season — F2.6). A
  // generated season is tagged roundGen so syncSeasonGames can extend it as the real
  // fixture list grows. The replay/running season keeps seed.rounds untouched.
  let roundRows = seed.rounds;
  const gen = {};
  if ((!roundRows || !roundRows.length) && seed.roundConfig && seed.roundConfig.startDate) {
    const { startDate, weeks = 2, count = 0 } = seed.roundConfig;
    roundRows = buildRoundWindows(startDate, weeks, count);
    gen.roundGen = true; gen.roundWeeks = weeks; gen.roundStart = startDate;
  }
  roundRows = roundRows || [];

  // Activate this season, deactivate any other.
  const existing = await listByPartition(T.season, 'season');
  for (const s of existing) {
    if (s.rowKey !== seasonId && s.active) await upsertEntity(T.season, { ...s, active: false });
  }
  await upsertEntity(T.season, {
    partitionKey: 'season', rowKey: seasonId, active: true,
    name: seed.name ? String(seed.name) : `Kausi ${seasonId}`, pricedFrom: String(seed.pricedFrom || ''),
    budget: seed.budget ?? ECON.budget, squadSize: seed.squadSize ?? ECON.squadSize,
    maxPlayers: seed.maxPlayers ?? ECON.maxPlayers, bands: JSON.stringify(seed.bands || {}),
    // Season-scoped extra player-eligible age tokens (e.g. ["U15"]) — lets a specific
    // test include a younger team as individual player cards WITHOUT changing the global
    // U18+ line (the real product stays U18+). Default none.
    playerAges: JSON.stringify(Array.isArray(seed.playerAges) ? seed.playerAges : []),
    // v2 live preseason beta (2026-08-04): keep harjoituspelit (syncSeasonGames reads
    // this); `startAt` = the EXISTING launch gate (setStart / notStarted → pre-start card);
    // `u15Flat` = a single flat seed price for U15 player cards (reconcileCards prices new
    // U15 entrants at this too). All default off.
    includeFriendlies: !!seed.includeFriendlies,
    includeAll: !!seed.includeAll, // keep BOTH series + friendlies (overrides the split)
    livePool: !!seed.livePool, // tick syncs games + reconciles the roster pool each run
    startAt: String(seed.startAt || ''),
    u15Flat: seed.u15Flat != null ? Number(seed.u15Flat) : null,
    // Sim/replay: an admin-advanced round pointer (settlement moves it forward) +
    // a sim clock (day-stepped by the cron; starts at the first round).
    currentRound: 0, simMode: true,
    simDate: (roundRows[0] && roundRows[0].startDate) || '', autoStep: false,
    ...gen,
  });

  // v2 live beta: the BAKED prior index ({normName→value} + team-by-age + maxes, from
  // gen-live-seed) lives in a SEPARATE 'seasonMeta' row so the hot getActiveSeason path
  // (partition 'season') never loads this multi-KB blob — reconcileCards reads it on
  // demand to price roster entrants with ZERO tulospalvelu calls. Only when provided.
  if (seed.priorIndex) {
    await upsertEntity(T.season, {
      partitionKey: 'seasonMeta', rowKey: seasonId,
      priorIndex: JSON.stringify(seed.priorIndex || {}),
      teamPrior: JSON.stringify(seed.teamPrior || {}),
      priorMaxPlayer: Number(seed.priorMaxPlayer) || 0,
      priorMaxTeam: Number(seed.priorMaxTeam) || 0,
    });
  }

  for (const j of roundRows) {
    await upsertEntity(T.rounds, {
      partitionKey: seasonId, rowKey: String(j.no),
      startDate: j.startDate, endDate: j.endDate,
      predictGameId: j.predictGameId || '', status: j.status || 'open',
    });
  }
  // Remove STALE rounds — a re-seed with FEWER rounds (e.g. weekly→2-week: 34→17) must
  // DROP the leftover higher-numbered rounds, not just upsert 0..N (upsert alone left
  // empty "phantom" jaksot 18–34 from the old weekly seed). ensureRoundsCover re-adds
  // any it later needs to cover the fixture list.
  const newRoundNos = new Set(roundRows.map((j) => String(j.no)));
  const existingRounds = await listByPartition(T.rounds, seasonId);
  const staleRounds = existingRounds.filter((r) => !newRoundNos.has(String(r.rowKey)));
  for (const r of staleRounds) {
    await deleteEntity(T.rounds, r.partitionKey, r.rowKey);
    // also drop everything keyed to that removed round (else orphaned scores/results/games)
    await clearPartition(T.scores, `${seasonId}|${r.rowKey}`);
    await clearPartition(T.results, `${seasonId}|${r.rowKey}`);
    await clearPartition(T.games, gamesKey(seasonId,r));
    await clearPartition(T.predictions, `${seasonId}|${r.rowKey}`);
  }

  const cards = seed.cards || [];
  await upsertBatch(T.cards, cards.map((c) => ({
    partitionKey: seasonId, rowKey: c.id,
    kind: c.kind, name: c.name, sub: c.sub || '',
    teamKey: c.teamKey || '', personName: c.personName || '', age: c.age || '',
    band: c.band, price: c.price, ownerCount: 0, lastPts: 0, seasonPts: 0, photo: '',
    priorForm: c.priorForm ?? null,
    // seed values so an admin "reset" can restore prices without re-uploading
    seedPrice: c.price, seedBand: c.band,
  })));
  // Remove STALE cards — a re-seed with a trimmed pool (e.g. players excluded via
  // gen-cards --overrides _exclude) must DROP the old cards, not just upsert the new
  // ones (upsert alone would leave excluded players lingering in the table).
  // ⚠️ SKIP when the seed carries NO cards — a LIVE seed (cards:[]) means "reconcileCards
  // owns the pool"; wiping here would nuke a reconciled live pool on any re-seed.
  if (cards.length) {
    const newIds = new Set(cards.map((c) => c.id));
    const existingCards = await listByPartition(T.cards, seasonId);
    const staleCards = existingCards.filter((c) => !newIds.has(c.rowKey));
    for (const c of staleCards) {
      await deleteEntity(T.cards, seasonId, c.rowKey);
      await clearPartition(T.cardHistory, `${seasonId}|${c.rowKey}`); // drop the excluded card's history too
    }
  }

  // round-0 snapshot so price/points history exists from the start.
  await inChunks(cards, 25, (c) => upsertEntity(T.cardHistory, {
    partitionKey: `${seasonId}|${c.id}`, rowKey: '0',
    price: c.price, band: c.band, pts: 0, ownerCount: 0, ownerPct: 0,
  }));

  return { seasonId, rounds: roundRows.length, cards: cards.length, generated: !!gen.roundGen };
}

// Extend a GENERATED season's round windows forward so they cover `throughDay`
// (YYYY-MM-DD) — e.g. playoffs pushing past the initial cadence. No-op for
// seed-defined (replay) seasons: only roundGen seasons carry roundWeeks/roundStart.
// Idempotent (never rewrites existing rounds, never shrinks). Returns the rounds. F2.6.
async function ensureRoundsCover(seasonId, throughDay) {
  const season = await getEntity(T.season, 'season', seasonId);
  const rounds = await getRounds(seasonId);
  if (!season || !season.roundGen || !/^\d{4}-\d{2}-\d{2}$/.test(String(throughDay || ''))) return rounds;
  const weeks = Number(season.roundWeeks) || 2;
  const startDate = season.roundStart || (rounds[0] && rounds[0].startDate);
  if (!startDate) return rounds;
  const lastEnd = rounds.length ? rounds[rounds.length - 1].endDate : null;
  if (lastEnd && throughDay <= lastEnd) return rounds; // already covered
  const ms = weeks * 7 * 86400000;
  const start = new Date(startDate + 'T00:00:00Z').getTime();
  const through = new Date(throughDay + 'T00:00:00Z').getTime();
  const need = Math.max(rounds.length, Math.ceil((through - start + 86400000) / ms));
  const have = new Set(rounds.map((r) => Number(r.rowKey)));
  for (const w of buildRoundWindows(startDate, weeks, need)) {
    if (have.has(w.no)) continue;
    await upsertEntity(T.rounds, {
      partitionKey: seasonId, rowKey: String(w.no),
      startDate: w.startDate, endDate: w.endDate, predictGameId: '', status: 'open',
    });
  }
  return getRounds(seasonId);
}

// --- M1: managers + squads ---

async function getManager(userId) {
  return getEntity(T.managers, userId, 'profile');
}

// A stable, opaque per-manager code that the manager's QR encodes (their identity
// at the rink kiosk). Redemption authority lives in the kiosk role, not the code.
const genQrCode = () => crypto.randomBytes(8).toString('hex');

// Create the manager row on first join / first squad save. Fills a nickname the
// first time one is known (from the Users profile). Every manager gets a stable
// qrCode; older rows are backfilled here the next time they're touched.
async function ensureManager(userId, nickname) {
  const existing = await getManager(userId);
  if (!existing) {
    await upsertEntity(T.managers, {
      partitionKey: userId, rowKey: 'profile',
      nickname: nickname || '', joinedAt: new Date().toISOString(), qrCode: genQrCode(),
    });
    return;
  }
  const patch = {};
  if (nickname && !existing.nickname) patch.nickname = nickname;
  if (!existing.qrCode) patch.qrCode = genQrCode();
  if (Object.keys(patch).length) await upsertEntity(T.managers, { ...existing, ...patch });
}

// The manager's QR code, creating the manager row + code if needed.
// Return the manager's kiosk QR — but do NOT create a manager just for this. Merely
// opening the app loads vouchers → this; creating a manager here inflated the count with
// people who never played. A user becomes a manager only via a real action (saveSquad /
// savePrediction). Non-managers have no vouchers anyway → null QR is fine.
async function ensureQrCode(userId) {
  const m = await getManager(userId);
  if (!m) return null;
  if (!m.qrCode) { const qr = genQrCode(); await upsertEntity(T.managers, { ...m, qrCode: qr }); return qr; }
  return m.qrCode;
}

// Resolve a scanned QR code back to its manager row. Small scale → a filtered
// table scan is fine (add a code→userId index entity later if it grows).
async function getManagerByCode(qrCode) {
  const code = String(qrCode || '').replace(/[^a-f0-9]/gi, '');
  if (!code) return null;
  const rows = await listEntities(T.managers, `qrCode eq '${code}'`);
  return rows[0] || null;
}

async function joinManager(userId, nickname) {
  await ensureManager(userId, nickname);
  return getManager(userId);
}

function parseSquad(row) {
  if (!row) return null;
  let cards = [];
  try { cards = JSON.parse(row.cards || '[]'); } catch { cards = []; }
  let roundStart = null;
  try { roundStart = JSON.parse(row.roundStart || 'null'); } catch { roundStart = null; }
  return {
    cards, captainId: row.captainId || null,
    seasonId: row.seasonId, roundNo: row.roundNo,
    bank: row.bank != null ? Number(row.bank) : null,
    roundStart,
    hasPlayedGame: row.hasPlayedGame == null
      ? null
      : row.hasPlayedGame === true || row.hasPlayedGame === 'true',
    transfersUsedThisRound: row.transfersUsedThisRound || 0,
    updatedAt: row.updatedAt,
  };
}

async function getSquad(userId) {
  return parseSquad(await getEntity(T.squads, userId, 'current'));
}

// Account-level played-game history. Newer seasons have per-account lineup snapshots;
// older settled rounds are recovered from that account's own score rows.
async function managerHasPlayedBefore(seasonId, userId, roundNo, rounds, season) {
  const snapshots = await listByPartition(T.lineups, `${seasonId}|${userId}`);
  if (snapshots.some((row) => Number(row.round) < roundNo)) return true;

  const earlierRounds = rounds
    .filter((row) => Number(row.rowKey) < roundNo)
    .sort((a, b) => Number(b.rowKey) - Number(a.rowKey));
  for (const row of earlierRounds) {
    const score = await getEntity(T.scores, `${seasonId}|${row.rowKey}`, userId);
    if (!score || !score.cards) continue;
    const games = await getRoundGames(seasonId, Number(row.rowKey));
    if (games.some((game) => hasResult(game) && gameStarted(game, season))) return true;
  }
  return false;
}

// Validate + persist a squad. Rules (LOCKED): exactly squadSize cards, ≤ maxPlayers
// player/goalie cards, sum of prices ≤ budget, captain in the squad. Lock-in: kept
// cards retain their buyPrice; new cards cost the current price. ≤ transfersPerRound
// card swaps per round (the first-ever build is free). Throws badRequest on any
// violation. ROLLING LOCK: already-started games of the round are frozen (with the
// pre-edit squad) before the edit applies, so an edit only affects not-yet-started
// games; the current squad is otherwise overwritten.
async function saveSquad(userId, cardIds, captainId, nickname) {
  const season = await getActiveSeason();
  if (!season) throw badRequest('Kausi ei ole käynnissä.');
  // maxPlayers from ECON (single source of truth) so a balance change applies to the
  // running season immediately, without migrating the stored season row.
  const budget = season.budget, squadSize = season.squadSize, minTeams = ECON.minTeams;

  const cards = await getCards(season.rowKey);
  const map = {};
  for (const c of cards) map[c.rowKey] = c;

  // Direct-edit model: a partial squad (0..squadSize) is allowed — you can play
  // with fewer cards. Only the upper bound + the other rules are hard limits.
  if (!Array.isArray(cardIds) || cardIds.length > squadSize) throw badRequest(`Enintään ${squadSize} korttia.`);
  if (new Set(cardIds).size !== cardIds.length) throw badRequest('Sama kortti valittu kahdesti.');
  for (const id of cardIds) if (!map[id]) throw badRequest('Tuntematon kortti kokoonpanossa.');
  if (cardIds.length && captainId && !cardIds.includes(captainId)) throw badRequest('Kapteenin on oltava kokoonpanossa.');
  // v2 (2026-07-19): ONE squad rule — a FULL squad must hold ≥ minTeams team cards
  // (2 team slots + 3 flex). minTeams and the old "maxPlayers" express the SAME
  // constraint (squadSize − minTeams = 3 players max); minTeams is the one we enforce.
  // Only checked on a complete squad so mid-build partial editing stays frictionless.
  const teamCount = cardIds.filter((id) => map[id].kind === 'team').length;
  if (cardIds.length === squadSize && teamCount < minTeams) throw badRequest(`Vähintään ${minTeams} joukkuekorttia.`);

  const rounds = await getRounds(season.rowKey);
  const curRound = activeRoundNo(season, rounds);
  const prev = await getSquad(userId);
  const roundGames = await getRoundGames(season.rowKey, curRound);
  // Captain lock: frozen for the round once a game involving one of the MANAGER'S OWN
  // cards has started. Uses the SIM clock in sim mode (a replay's games have historical
  // dates → wall-clock would read them ALL as started → the captain would be permanently
  // locked). And it keys off the manager's own cards — an unrelated team's kickoff tells
  // you nothing about your cards, so it must not freeze your captain.
  const myTeamKeys = new Set();
  for (const c of (prev && prev.cards) || []) {
    const cd = map[c.id];
    if (cd) myTeamKeys.add(cd.kind === 'team' ? (cd.teamKey || String(c.id).slice(2)) : (cd.sub || cd.teamKey || ''));
  }
  const roundStarted = roundGames.some((g) => myTeamKeys.has(teamKey(g)) && gameStarted(g, season));

  // The captain is frozen once one of your cards' games has started (games aren't
  // simultaneous → switching after a card played was exploitable). The ONLY allowed
  // captain is the frozen one: you can't reassign it, AND you can't remove the captain
  // card so the client picks a new one. (Removal used to slip through — cardIds no
  // longer contained the old captain, so the guard didn't fire — which surfaced a
  // misleading "new captain" that would never actually score 2×.) The captain card
  // therefore stays locked in the squad until the round settles.
  if (roundStarted && ((captainId || '') !== ((prev && prev.captainId) || ''))) {
    throw badRequest('Kapteenia ei voi enää vaihtaa — jakson pelit ovat alkaneet.');
  }

  // TRADE LOCK: a card whose OWN game has kicked off is frozen for BOTH buying and selling
  // until the next reband prices that game in (isCardTradeLocked / pricedThrough). Closes a
  // price-timing exploit in both directions: livePrice only moves at the hourly liveReband,
  // so without the lock you could sell a card that just played BADLY before its drop lands,
  // or buy one that played WELL before its rise lands — front-running a move you already know.
  // The lock is BRIEF (kickoff → next reband), not the whole round: cards free again at the
  // new price. Scoring was already safe via the soft freeze; this protects the ECONOMY.
  const lockByTeam = lockGamesByTeam(season, roundGames);
  const prevSquadIds = ((prev && prev.cards) || []).map((c) => c.id);
  const locked = (id) => isCardTradeLocked(map[id], lockByTeam);
  if (prevSquadIds.some((id) => !cardIds.includes(id) && locked(id))) throw badRequest('Peli on käynnissä — tätä korttia ei voi myydä ennen kuin sen hinta on päivittynyt pelin jälkeen.');
  if (cardIds.some((id) => !prevSquadIds.includes(id) && locked(id))) throw badRequest('Peli on käynnissä — tätä korttia ei voi ostaa ennen kuin sen hinta on päivittynyt pelin jälkeen.');

  // Rolling lock: before applying this edit, freeze any game of the current round
  // that has ALREADY started, keeping the PRE-edit squad for it — so you can't swap
  // a card/captain for a game in progress and have it count. Not-yet-started games
  // stay editable. Snapshots are insert-once, so the earliest freeze wins.
  if (prev && prev.cards && prev.cards.length) {
    try { await freezeStartedGames(season, curRound, userId, prev.cards.map((c) => c.id), prev.captainId, roundGames); } catch (e) { /* best-effort */ }
  }

  // Money-in-hand: `bank` is stored and moves per transaction — selling a card
  // credits its CURRENT price, buying one debits the current price (so a price rise
  // is realised as profit when you sell). Legacy squads (no stored bank) start from
  // budget − what they paid. The bank never goes negative.
  const prevBuy = {};
  if (prev) for (const c of prev.cards || []) prevBuy[c.id] = c.buyPrice;
  // U5: trade at the LIVE price (livePrice ?? price) — buying/selling mid-round uses
  // the current market price, not the last settled one. buyPrice lock-in is unchanged
  // (the price you pay is locked into your squad). livePrice == price when the feature
  // hasn't moved it (off-season / no game played) → identical to before.
  const curPrice = (id) => { const c = map[id] || {}; return Number(c.livePrice != null ? c.livePrice : c.price) || 0; };
  let bank = prev && prev.bank != null ? prev.bank
    : prev ? budget - (prev.cards || []).reduce((s, c) => s + (Number(c.buyPrice) || 0), 0)
    : budget;
  for (const c of (prev && prev.cards) || []) if (!cardIds.includes(c.id)) bank += curPrice(c.id); // sold
  for (const id of cardIds) if (prevBuy[id] == null) bank -= curPrice(id); // bought
  if (bank < 0) throw badRequest('Budjetti ei riitä.');
  const squadCards = cardIds.map((id) => ({ id, buyPrice: prevBuy[id] != null ? prevBuy[id] : curPrice(id) }));

  // Transfers are free until THIS MANAGER has had a game played in Ahmaliiga. After
  // that, every added card costs one transfer, counted cumulatively across the round.
  // The account marker persists between rounds; old accounts are backfilled from their
  // own lineup snapshots / score rows. The first transfersPerRound are free; extras
  // cost TRANSFER_PENALTY points each at settlement.
  const roundStart = prev && prev.roundNo === curRound
    ? (Array.isArray(prev.roundStart) ? prev.roundStart : (prev.cards || []).map((c) => c.id))
    : prev ? (prev.cards || []).map((c) => c.id)
    : [];
  const prevIds = prev && prev.roundNo === curRound ? (prev.cards || []).map((c) => c.id) : roundStart;
  const prevUsed = prev && prev.roundNo === curRound ? (Number(prev.transfersUsedThisRound) || 0) : 0;
  const addsNow = cardIds.filter((id) => !prevIds.includes(id)).length; // cards brought in since the last save
  const hasPlayedBefore = prev && prev.hasPlayedGame != null
    ? prev.hasPlayedGame
    : await managerHasPlayedBefore(season.rowKey, userId, curRound, rounds, season);
  const hasPlayedGame = hasPlayedBefore || roundStarted;
  const transfersUsed = hasPlayedGame ? prevUsed + addsNow : prevUsed;

  await ensureManager(userId, nickname);
  const row = {
    partitionKey: userId, rowKey: 'current',
    seasonId: season.rowKey, roundNo: curRound,
    cards: JSON.stringify(squadCards), captainId, bank,
    roundStart: JSON.stringify(roundStart),
    hasPlayedGame,
    transfersUsedThisRound: transfersUsed, updatedAt: new Date().toISOString(),
  };
  await upsertEntity(T.squads, row);

  // Append-only audit of this edit (best-effort — logging must never break a save). Lets
  // us replay a manager's exact edit sequence to resolve transfer-penalty disputes + feed
  // engagement analytics. PK = seasonId|userId, RK = timestamp (asc = chronological).
  try {
    const nowIso = new Date().toISOString();
    const added = cardIds.filter((id) => !prevIds.includes(id));
    const removed = prevIds.filter((id) => !cardIds.includes(id));
    const penaltyNow = ECON.transferPenalty * Math.max(0, transfersUsed - ECON.transfersPerRound);
    await insertEntity(T.squadLog, {
      partitionKey: `${season.rowKey}|${userId}`,
      rowKey: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      round: curRound, ts: nowIso,
      added: JSON.stringify(added), removed: JSON.stringify(removed),
      cards: JSON.stringify(cardIds), captainId: captainId || '',
      addsNow, transfersUsedThisRound: transfersUsed, penaltyNow, bank,
      roundStarted,
    });
  } catch (e) { /* audit log is best-effort */ }

  return { ...parseSquad(row), bank, spent: budget - bank, freeTransfers: ECON.transfersPerRound, transfersUsed };
}

// --- M2: results + settlement (replay a past season) ---

async function loadResults(seasonId, resultsObj, reasonsObj) {
  const byRound = {};
  for (const [cardId, jm] of Object.entries(resultsObj || {})) {
    for (const [j, pts] of Object.entries(jm)) {
      const reason = (reasonsObj && reasonsObj[cardId] && reasonsObj[cardId][j]) || '';
      (byRound[j] = byRound[j] || []).push({ partitionKey: `${seasonId}|${j}`, rowKey: cardId, pts: Number(pts) || 0, reason });
    }
  }
  let rows = 0;
  for (const arr of Object.values(byRound)) { await upsertBatch(T.results, arr); rows += arr.length; }
  return { rounds: Object.keys(byRound).length, rows };
}

async function getResults(seasonId, round) {
  const rows = await listByPartition(T.results, `${seasonId}|${round}`);
  const out = {};
  for (const r of rows) out[r.rowKey] = Number(r.pts) || 0;
  return out;
}

// Persist a round's results into AhmaliigaResults (the runtime replacement for the
// offline loadResults). Clears the round first so a stale card can't linger.
async function writeRoundResults(seasonId, round, results, reasons) {
  await clearPartition(T.results, `${seasonId}|${round}`);
  const ents = Object.keys(results || {}).map((id) => ({
    partitionKey: `${seasonId}|${round}`, rowKey: id,
    pts: Number(results[id]) || 0, reason: (reasons && reasons[id]) || '',
  }));
  if (ents.length) await upsertBatch(T.results, ents);
  return ents.length;
}

// {cardId: {pts, reason}} for a round — used by the summary "why" lines.
async function getResultsFull(seasonId, round) {
  const rows = await listByPartition(T.results, `${seasonId}|${round}`);
  const out = {};
  for (const r of rows) out[r.rowKey] = { pts: Number(r.pts) || 0, reason: r.reason || '' };
  return out;
}

async function listManagers() {
  const rows = await listEntities(T.managers, "RowKey eq 'profile'");
  return rows.map((r) => ({ userId: r.partitionKey, nickname: r.nickname || '', isBot: !!r.isBot }));
}

// Cumulative avg points/round for every card up to (incl.) `round` — drives the reband.
async function cumForm(seasonId, round, dressedThisRound) {
  const sums = {}, counts = {};
  let lastRoundResults = {};
  for (let j = 0; j <= round; j++) {
    const r = await getResults(seasonId, j);
    if (j === round) lastRoundResults = r;
    for (const [id, pts] of Object.entries(r)) { sums[id] = (sums[id] || 0) + pts; counts[id] = (counts[id] || 0) + 1; }
  }
  // A card that DRESSED but scored 0 this round counts as a 0-point round (not "no game")
  // so it ranks/prices by having taken the ice — else it has no form at all and is shielded
  // from dropping, which let "play + blank" hold above "play + score a little".
  if (dressedThisRound) for (const id of dressedThisRound) {
    if (!(id in lastRoundResults)) { sums[id] = sums[id] || 0; counts[id] = (counts[id] || 0) + 1; }
  }
  const form = {};
  for (const id of Object.keys(counts)) form[id] = counts[id] ? (sums[id] || 0) / counts[id] : null;
  return { form, sums }; // form = avg/round (pricing), sums = season total pts
}

// Assign a price tier per card by form rank: best form → prices[0] (highest), worst
// → prices[last]. `prices` is a highest→lowest array. `skew` shapes the bucketing:
// 1 = even buckets (teams); >1 = few cards in the top tiers + a long cheap tail
// (players). No form (not yet played) → the middle tier.
// VALUE-based (2026-07-19): a card's target price tracks its form's MAGNITUDE, not its
// rank — equal form → equal price, and a much bigger form → a strictly higher price
// (the old rank buckets collapsed very different seasons to the same tier). price =
// form/maxForm mapped onto the ladder, snapped to the nearest step. The "few elite +
// long tail" shape falls out of the form distribution (no skew). No form → mid. Callers
// apply priceStepCap so a card still climbs to the ceiling only gradually. IDENTICAL
// math to gen-cards assignBands. `skew` is accepted for compatibility but unused.
// `defenderIds` (optional): the RX defender-pricing model. A card in the set is priced
// WITHIN its position class — vs the best DEFENDER's form anchored to the 2nd tier (60 for
// players) — instead of vs the whole pool's max (a top forward, which craters defenders).
// It takes the HIGHER of the class price and the plain global price, so a defender who
// genuinely OUT-scores the forwards on absolute merit can still climb to the ceiling (no
// hard cap). Everyone else (forwards, KP, goalies, teams) is priced globally, exactly as
// before. Omit the set (teams call, or a non-live season) → pure global, byte-identical.
function bandPricesFrom(pool, form, prices, skew = 1, defenderIds = null) {
  const vals = pool.map((c) => form[c.rowKey]).filter((v) => v != null);
  const max = vals.length ? Math.max(...vals) : 0;
  const mid = prices[Math.floor(prices.length / 2)];
  const snap = (target) => { let best = prices[0]; for (const t of prices) if (Math.abs(t - target) < Math.abs(best - target)) best = t; return best; };
  const isDef = (c) => !!(defenderIds && defenderIds.has(c.rowKey));
  const defVals = pool.filter(isDef).map((c) => form[c.rowKey]).filter((v) => v != null);
  const maxDef = defVals.length ? Math.max(...defVals) : 0;
  const anchor = prices.length > 1 ? prices[1] : prices[0]; // defender class anchor = 2nd tier (60)
  const out = {};
  for (const c of pool) {
    const v = form[c.rowKey];
    if (v == null) { out[c.rowKey] = mid; continue; }
    const global = max > 0 ? snap((v / max) * prices[0]) : mid;
    out[c.rowKey] = (isDef(c) && maxDef > 0) ? Math.max(snap((v / maxDef) * anchor), global) : global;
  }
  return out;
}
// Coarse band name (still 3 labels) for the UI: top tier = kallis, bottom = halpa,
// the in-between steps = keski.
const bandNameOf = (price, prices) => (price >= prices[0] ? 'kallis' : price <= prices[prices.length - 1] ? 'halpa' : 'keski');

// Value-based launch price for a SINGLE roster entrant from its baked prior (magnitude,
// not rank): price = snap(prior/maxPrior × ladder[0]); no prior → mid; seedClamp caps at
// the 2nd tier so a fresh card never starts at the ceiling (reached only by appreciation).
// IDENTICAL math to tools/gen-cards.js assignBands — used by reconcileCards for mid-season
// pool additions so a late entrant is priced exactly as the initial seed would have.
function priorPrice(prior, maxPrior, ladder, seedClamp = true) {
  const mid = ladder[Math.floor(ladder.length / 2)];
  if (prior == null || !(maxPrior > 0)) return mid;
  const snap = (t) => { let best = ladder[0]; for (const x of ladder) if (Math.abs(x - t) < Math.abs(best - t)) best = x; return best; };
  const p = snap((prior / maxPrior) * ladder[0]);
  return seedClamp ? Math.min(p, ladder[1]) : p; // cap at 2nd tier (no ceiling at entry)
}

async function recomputeSeasonScores(seasonId, uptoRound) {
  const totals = {};
  for (let j = 0; j <= uptoRound; j++) {
    const rows = await listByPartition(T.scores, `${seasonId}|${j}`);
    for (const r of rows) totals[r.rowKey] = (totals[r.rowKey] || 0) + (Number(r.total) || 0);
  }
  const arr = Object.entries(totals).map(([userId, total]) => ({ userId, total: Math.round(total * 10) / 10 }));
  arr.sort((a, b) => b.total - a.total);
  arr.forEach((r, i) => { r.rank = i + 1; });
  for (const r of arr) await upsertEntity(T.seasonScores, { partitionKey: seasonId, rowKey: r.userId, total: r.total, rank: r.rank });
  return arr.length;
}

// Settle one round: freeze each manager's lineup (once), score from the historical
// results, rank, recompute the season table, then reband card prices for the next
// round and advance the pointer. Idempotent (re-running recomputes cleanly).
// --- Late results: a round waits before it closes -------------------------------------
// U11/U12 scorekeepers often file a result a day or two after the game. A round that closed
// on schedule would hand the prize to whoever led the games that WERE filed — and that
// cannot be undone: a voucher is keyed by (user, prize), so re-settling issues a SECOND
// voucher to the real winner instead of moving the first one. So a round with a played-but
// -unscored game is HELD: the next round starts on time and points stay visible, but the
// round is not scored, priced or paid out until the last result lands — or the wait runs
// out, whichever comes first. A week (user 2026-09-27) is deliberately generous; results
// normally land within hours, and the hold ends the moment they do, not at the deadline.
const SETTLE_GRACE_MS = 7 * 24 * 60 * 60_000;

// When the wait for round `jrow` runs out: the end of its last FINNISH day + the grace
// period (helsinkiMs, not a hardcoded +03:00 — the offset is +02:00 in winter).
// 23:59 (not midnight) so it reads as an evening, not the small hours of the next day.
const settleDeadlineMs = (jrow) =>
  helsinkiMs(`${jrow.endDate} 23:59`) + SETTLE_GRACE_MS;

// Games of a round that have started but carry no result yet. Sim/replay seasons have every
// result stored up front, so this is empty there — a backtest never waits.
const awaitingResults = (games, simDate) =>
  (games || []).filter((g) => kickedOff(g, simDate) && !hasResult(g));

// Should this round be held instead of settled? Returns null when it is ready to close, or
// the reason it is not — what is missing and when the wait ends (both shown to managers, so
// nobody has to guess when their prize is decided).
async function settleHold(seasonId, seasonRow, round, rounds) {
  const jrow = (rounds || await getRounds(seasonId)).find((j) => Number(j.rowKey) === round);
  if (!jrow || !jrow.endDate) return null;
  // Already closed → never re-open it. The admin's "päivitä trendit" re-settles every past
  // round; that must stay idempotent, not send an old jakso back into waiting.
  if (jrow.status === 'settled') return null;
  if (Date.now() >= settleDeadlineMs(jrow)) return null; // waited long enough — late results are then final
  const simDate = seasonRow && seasonRow.simMode ? seasonRow.simDate : null;
  const missing = awaitingResults(await getRoundGames(seasonId, round), simDate);
  if (!missing.length) return null;
  return {
    pending: true, round, missing: missing.length,
    deadline: new Date(settleDeadlineMs(jrow)).toISOString(),
    games: missing.map((g) => ({ date: g.date, home: g.home, away: g.away, level: g.level })),
  };
}

// The captain in force when round `round` ended: the one set by the manager's last edit
// made DURING or BEFORE that round (the audit log carries a captainId per edit). Falls back
// to the current captain for a manager who has never edited that far back.
async function captainAtRoundEnd(seasonId, userId, sq, round) {
  try {
    const rows = await listByPartition(T.squadLog, `${seasonId}|${userId}`);
    const past = rows.filter((r) => Number(r.round) <= round)
      .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    if (past.length) return past[past.length - 1].captainId || null;
  } catch (e) { /* fall back to the current captain */ }
  return (sq && sq.captainId) || null;
}

// Transfers a manager used in `round`, read back from the append-only edit log (the squad
// row keeps the counter only for the round it is currently on). Last edit of that round
// carries the final count.
async function transfersUsedInRound(seasonId, userId, round) {
  try {
    const rows = await listByPartition(T.squadLog, `${seasonId}|${userId}`);
    const mine = rows.filter((r) => Number(r.round) === round)
      .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    if (mine.length) return Number(mine[mine.length - 1].transfersUsedThisRound) || 0;
  } catch (e) { /* no log → no penalty evidence */ }
  return 0;
}

// Freeze the held round's lineups at the squad each manager had when the round ENDED — not
// the squad they have whenever the round finally closes. Without this a hold would score a
// week-old round against squads already rebuilt for the next one: the rolling lock only
// snapshots a game when its owner saves during that round, and everything unfrozen falls
// back to the CURRENT squad at settlement. Snapshots are insert-once, so the genuine
// mid-round freezes always win over this reconstruction.
async function freezeHeldLineups(seasonRow, round, games) {
  const seasonId = seasonRow.rowKey;
  const managers = await listManagers();
  let frozen = 0;
  // Batched: one partition read + one batched write per manager, run in parallel chunks.
  // Snapshot-by-snapshot (freezeStartedGames) would be ~1 read per manager per game — with
  // a full pool that is thousands of round-trips in a single tick.
  await inChunks(managers, 8, async (m) => {
    try {
      const sq = await getSquad(m.userId);
      if (!sq || !sq.cards || !sq.cards.length) return;
      // A manager who has already edited for a LATER round carries their pre-edit squad in
      // `roundStart` (re-anchored on the first save of each round) — that IS the squad they
      // ended this round with. One who hasn't edited since still holds it in `cards`.
      const ids = (Number(sq.roundNo) > round && Array.isArray(sq.roundStart) && sq.roundStart.length)
        ? sq.roundStart
        : sq.cards.map((c) => c.id);
      const captainId = await captainAtRoundEnd(seasonId, m.userId, sq, round);
      // Insert-once semantics, kept by filtering against what is already there: a genuine
      // mid-round freeze (the manager edited while the round ran) must never be overwritten.
      const have = new Set((await listByPartition(T.lineups, `${seasonId}|${m.userId}`)).map((r) => r.rowKey));
      const rows = [];
      for (const g of games) {
        const key = kickoffKey(g.date);
        if (have.has(key)) continue;
        have.add(key); // two games can share a kickoff moment
        rows.push(lineupRow(seasonId, m.userId, key, g.date, round, ids, captainId));
      }
      if (games.length && !have.has(captainKey(round))) {
        rows.push(lineupRow(seasonId, m.userId, captainKey(round), '', round, [], captainId));
      }
      if (rows.length) { await upsertBatch(T.lineups, rows); frozen += rows.length; }
    } catch (e) { /* best-effort per manager — never blocks the hold */ }
  });
  return frozen;
}

// Hold the round: flag it (so every view can say "not final yet, decided by <date>") and
// still open the NEXT round — the calendar moves on even when the paperwork doesn't, so
// transfers and lineups are never blocked by someone else's missing result.
async function holdRound(seasonId, seasonRow, round, hold) {
  const rounds = await getRounds(seasonId);
  const jrow = rounds.find((j) => Number(j.rowKey) === round);
  // Lineups are frozen ONCE per held round (`lineupsFrozen`), on the first tick that sees
  // it held — after that the snapshots exist and re-running would only cost reads.
  let froze = 0;
  if (jrow && !jrow.lineupsFrozen) {
    try { froze = await freezeHeldLineups(seasonRow, round, await getRoundGames(seasonId, round)); }
    catch (e) { /* best-effort */ }
  }
  if (jrow) await transact(T.rounds, [['update', { partitionKey: seasonId, rowKey: jrow.rowKey, status: 'pending',
    settleDeadline: hold.deadline, settleMissing: hold.missing, lineupsFrozen: true }, 'Merge']]);
  const nextNo = Math.min(round + 1, rounds.length - 1);
  // Forward only: never rewind a pointer an admin moved further ahead.
  if (Number(seasonRow.currentRound || 0) < nextNo) {
    await upsertEntity(T.season, { ...seasonRow, currentRound: nextNo });
  }
  return hold;
}

// The round the app treats as LIVE: the first that is neither settled nor held. Without the
// `pending` skip, a held round would keep being rebanded and shown as the current one while
// its successor was already being played.
const liveRoundRow = (rounds) => rounds.find((j) => j.status !== 'settled' && j.status !== 'pending');

// The held round (at most one), for the dashboard / ranking notice.
const pendingRoundRow = (rounds) => rounds.find((j) => j.status === 'pending');

async function settleRound(seasonId, round, opts = {}) {
  const seasonRow = await getEntity(T.season, 'season', seasonId);
  if (!seasonRow) throw badRequest('Kausi puuttuu.');
  // Hold the WHOLE settle, not just the prize: settleRound also steps card prices from
  // their current value, so running it twice would move them twice and there is no clean
  // undo. `force` = an admin deciding to close it now.
  if (!opts.force) {
    const hold = await settleHold(seasonId, seasonRow, round);
    if (hold) return holdRound(seasonId, seasonRow, round, hold);
  }
  // LIVE pool: reconcile the roster FIRST so a player added just before their game has a
  // card in time for name-match scoring (no orphan points). No-op for non-live seasons.
  try { await reconcileCards(seasonId); } catch (e) { /* best-effort */ }
  const rounds = await getRounds(seasonId);
  // LIVE: compute this round's results from tulospalvelu (games + box scores) and
  // persist them into AhmaliigaResults — replaces the offline loadResults. Robust:
  // if the runtime compute fails or comes back empty (worker down, games not synced),
  // fall back to whatever is already stored so settlement never breaks. `perGame`
  // (per-game card points) drives the rolling-lock attribution; null → aggregate.
  let perGame = null, liveGames = null;
  try {
    const live = await computeRoundResults(seasonId, round);
    if (live && live.results && Object.keys(live.results).length) {
      await writeRoundResults(seasonId, round, live.results, live.reasons);
      perGame = live.perGame; liveGames = live.gameList;
    }
  } catch (e) { /* keep existing AhmaliigaResults */ }
  // Capture team rosters (kokoonpano) from this round's game reports — best-effort, never
  // blocks settlement. Accumulates per team across the season for the team-card view.
  try { await captureRosters(seasonId, round); } catch (e) { /* best-effort */ }
  const resJ = await getResults(seasonId, round);
  const cards = await getCards(seasonId);
  const cardMap = {};
  for (const c of cards) cardMap[c.rowKey] = c;
  const managers = await listManagers();

  // prediction bonus inputs for this round
  const games = liveGames || await getRoundGames(seasonId, round);
  const gameMap = {};
  for (const g of games) gameMap[g.gameId] = g;
  const predRows = await listByPartition(T.predictions, `${seasonId}|${round}`);
  const predMap = {};
  for (const p of predRows) predMap[p.rowKey] = { gameId: p.gameId, homeGoals: p.homeGoals, awayGoals: p.awayGoals };

  const ownerCount = {};
  const roundRows = [];
  const wasSettled = rounds.some((j) => Number(j.rowKey) === round && j.status === 'settled');
  for (const m of managers) {
    const existing = await getEntity(T.scores, `${seasonId}|${round}`, m.userId);
    const sq = await getSquad(m.userId);
    // On a RE-SETTLE, only touch managers who already had a score this round — a late
    // joiner must NOT be retroactively scored on rounds before they joined.
    if (wasSettled && !(existing && existing.cards)) continue;
    if ((!sq || !sq.cards.length) && !(existing && existing.cards)) continue;

    // RE-SETTLE = "refresh trends/prices/cumulative WITHOUT changing standings" (its
    // stated purpose). PRESERVE each already-settled round's score exactly: early
    // rounds predate the per-game lineup snapshots, so recomputing them from the
    // (moved-on) current squad would silently rewrite history — and a late OT/shootout
    // sync is deliberately NOT back-applied to settled rounds for the same reason.
    if (wasSettled && existing && existing.cards) {
      let brk = {}, ci = {};
      try { brk = JSON.parse(existing.breakdown || '{}'); } catch { brk = {}; }
      try { ci = JSON.parse(existing.cards || '{}'); } catch { ci = {}; }
      for (const id of (ci.ids || [])) ownerCount[id] = (ownerCount[id] || 0) + 1;
      roundRows.push({ userId: m.userId, total: Number(existing.total) || 0, ids: ci.ids || [], captainId: ci.captainId || null, breakdown: brk, penalty: Number(existing.penalty) || 0 });
      continue;
    }

    const curIds = sq ? sq.cards.map((c) => c.id) : [];
    const curCaptain = sq ? sq.captainId : null;

    // Rolling lock: the round is being finalised → freeze a snapshot for EVERY game
    // still unfrozen (current squad = the squad at those kickoffs, since no later
    // edit froze them). After this every game has an immutable snapshot → scoring
    // and re-settle read only snapshots, never the (possibly moved-on) current squad.
    if (curIds.length) {
      try { await freezeStartedGames(seasonRow, round, m.userId, curIds, curCaptain, games, true); } catch (e) { /* best-effort */ }
    }
    const lineups = await getLineupsMap(seasonId, m.userId);

    const breakdown = {}; let total = 0;
    // What the round is scored AGAINST: the effective (rolling-lock) squad and the round
    // captain, not the manager's squad today. They differ whenever settlement happens after
    // the manager has moved on — always, once a round can be HELD for late results.
    let effIds = curIds, effCaptain = curCaptain;
    if (perGame) {
      // Score each game against the squad frozen at ITS kickoff (rolling lock), but the
      // CAPTAIN is round-wide (locked at the first kickoff), not per-game.
      const roundCaptain = roundCaptainOf(lineups, round, curCaptain);
      const owned = new Set();
      for (const g of games) {
        const pg = perGame[g.gameId]; if (!pg) continue;
        const { ids } = effectiveSquad(g, lineups, curIds, curCaptain);
        for (const id of ids) {
          owned.add(id);
          const pts = pg[id]; if (!pts) continue;
          const eff = id === roundCaptain ? pts * 2 : pts;
          breakdown[id] = (breakdown[id] || 0) + eff; total += eff;
        }
      }
      for (const id of owned) ownerCount[id] = (ownerCount[id] || 0) + 1;
      effIds = [...owned]; effCaptain = roundCaptain;
    } else {
      // Fallback (no per-game data): aggregate scoring with the current/frozen squad.
      let ids = curIds, captainId = curCaptain;
      if (existing && existing.cards) { try { const p = JSON.parse(existing.cards); if (p.ids) { ids = p.ids; captainId = p.captainId; } } catch { /* keep */ } }
      for (const id of ids) {
        const pts = resJ[id] || 0; const eff = id === captainId ? pts * 2 : pts;
        breakdown[id] = eff; total += eff;
        ownerCount[id] = (ownerCount[id] || 0) + 1;
      }
      effIds = ids; effCaptain = captainId;
    }

    // Transfer penalty: reuse the frozen value on re-settle (the current squad may
    // have moved to a later round), else compute from transfers made this round. The squad
    // row only carries the counter for the round it is CURRENTLY on, so once the manager
    // has saved for a later round it is gone — read it back from the audit log instead, or
    // a jakso settled late would quietly forgive every extra transfer made in it.
    let penalty = 0;
    if (existing && existing.penalty != null && existing.penalty !== '') penalty = Number(existing.penalty) || 0;
    else {
      const used = (sq && Number(sq.roundNo) === round)
        ? (Number(sq.transfersUsedThisRound) || 0)
        : await transfersUsedInRound(seasonId, m.userId, round);
      penalty = ECON.transferPenalty * Math.max(0, used - ECON.transfersPerRound);
    }

    const pred = predMap[m.userId];
    const pbonus = pred ? predictionBonus(pred, gameMap[pred.gameId]) : 0;
    if (pbonus) { breakdown._predict = pbonus; total += pbonus; }
    if (penalty) { breakdown._transfers = -penalty; total -= penalty; }
    for (const k of Object.keys(breakdown)) breakdown[k] = Math.round(breakdown[k] * 10) / 10;
    roundRows.push({ userId: m.userId, total: Math.round(total * 10) / 10, ids: effIds, captainId: effCaptain || null, breakdown, penalty });
  }
  roundRows.sort((a, b) => b.total - a.total);
  roundRows.forEach((r, i) => { r.rank = i + 1; });
  for (const r of roundRows) {
    await upsertEntity(T.scores, {
      partitionKey: `${seasonId}|${round}`, rowKey: r.userId,
      total: r.total, rank: r.rank, captainId: r.captainId || '',
      cards: JSON.stringify({ ids: r.ids, captainId: r.captainId }),
      breakdown: JSON.stringify(r.breakdown),
      penalty: r.penalty || 0,
    });
  }

  // Per-manager notifications (humans only) — a round-level summary from the data
  // on hand. Emitted ONLY on the FIRST settlement of a round (not on re-settle),
  // so notifications a manager has read or deleted don't come back to life.
  // reverse-round prefix so the inbox lists the newest round first.
  const humanIds = new Set(managers.filter((m) => !m.isBot).map((m) => m.userId));
  const nowIso = new Date().toISOString();
  const revRound = String(1000 - round).padStart(4, '0');
  const MSG_ORDER = { round: 0, captain: 1, best: 2, predict: 3, penalty: 4 };
  for (const r of roundRows) {
    if (wasSettled || !humanIds.has(r.userId)) continue;
    const msgs = [{ kind: 'round', title: `Jakso ${round + 1} ratkaistu`, body: `Sijoituit sijalle ${r.rank}.`, points: r.total }];
    if (r.captainId && cardMap[r.captainId] && r.breakdown[r.captainId]) {
      const capPts = Math.round((r.breakdown[r.captainId] || 0) * 10) / 10; // already ×2
      msgs.push({ kind: 'captain', title: `Kapteeni: ${cardMap[r.captainId].name}`, body: `Toi ${capPts} p (2×).`, points: capPts });
    }
    // best card = the manager's highest-scoring card this round (from their actual,
    // rolling-lock breakdown — captains excluded from the raw compare via the raw pts)
    let best = null;
    for (const [id, p] of Object.entries(r.breakdown)) { if (id.startsWith('_')) continue; if (!best || p > best.p) best = { id, p }; }
    if (best && best.p > 0 && cardMap[best.id]) msgs.push({ kind: 'best', title: `Paras korttisi: ${cardMap[best.id].name}`, body: `Toi ${best.p} p tässä jaksossa.`, points: best.p });
    if (predMap[r.userId]) {
      const pb = r.breakdown._predict || 0;
      msgs.push(pb
        ? { kind: 'predict', title: 'Veikkauksesi osui', body: `+${pb} bonuspistettä.`, points: pb }
        : { kind: 'predict', title: 'Veikkaus ei osunut', body: 'Ei bonuspisteitä tällä kertaa.', points: 0 });
    }
    if (r.penalty) msgs.push({ kind: 'penalty', title: 'Ylimääräiset siirrot', body: `-${r.penalty} p ylimääräisistä siirroista.`, points: -r.penalty });
    for (const m of msgs) {
      await upsertEntity(T.messages, {
        partitionKey: r.userId, rowKey: `${revRound}|${MSG_ORDER[m.kind]}`,
        kind: m.kind, title: m.title, body: m.body, points: m.points,
        round, createdAt: nowIso, read: false,
      });
    }
    // B8 push — ONE per manager for the result/turnover (not per breakdown line).
    // Only on the FIRST settlement: a re-settle (manual re-run / late live-sync) refreshes
    // scores/trends silently and must NOT re-push "Jakso N ratkaistu" to everyone.
    if (!wasSettled) {
      const isLast = round >= rounds.length - 1;
      try {
        await sendPush(r.userId, {
          title: `Jakso ${round + 1} ratkaistu`,
          body: isLast
            ? `Sait ${r.total} p — kausi päättyi. Katso lopullinen sijoituksesi.`
            : `Sait ${r.total} p (sija ${r.rank}). Jakso ${round + 2} alkoi — päivitä pakkasi.`,
          url: isLast ? '/ahmaliiga/ranking?tab=season' : '/ahmaliiga',
          tag: `ahmaliiga-settle-${round}`,
        });
      } catch (e) { /* best-effort */ }
    }
  }

  const jrow = rounds.find((j) => Number(j.rowKey) === round);
  // Clear the hold marks with the same write — a settled round has no deadline left.
  if (jrow) await transact(T.rounds, [['update', { partitionKey: seasonId, rowKey: jrow.rowKey,
    status: 'settled', settleDeadline: '', settleMissing: 0, lineupsFrozen: false }, 'Merge']]);
  const nextRound = Math.min(round + 1, rounds.length - 1);
  // Advance the sim clock to the next round's start so a MANUAL "Ratkaise jakso" moves
  // the game forward (pointer + clock stay in sync) — settling a round used to leave the
  // clock stuck on the just-settled round. Replay only (not realClock), monotonic (never
  // rewind on a re-settle). stepSim overwrites simDate with its own target afterwards, so
  // auto-stepping is unaffected.
  const nextRow = rounds.find((j) => Number(j.rowKey) === nextRound);
  const simDate = (seasonRow.simMode && !seasonRow.realClock && nextRow && nextRow.startDate > (seasonRow.simDate || ''))
    ? nextRow.startDate : seasonRow.simDate;
  await upsertEntity(T.season, { ...seasonRow, currentRound: nextRound, simDate });

  // recompute the WHOLE cumulative (0..last) so re-settling an earlier round stays correct
  await recomputeSeasonScores(seasonId, rounds.length - 1);

  // reband for next round + snapshot this round's price/points/ownership
  const dressed = await dressedCardIds(seasonId, round); // played (in lineup) but 0 pts → still ranks
  const defenderIds = await defenderCardIds(seasonId, round); // RX: price defenders within their class
  const { form, sums } = await cumForm(seasonId, round, dressed);
  const priceT = bandPricesFrom(cards.filter((c) => c.kind === 'team'), form, ECON.band);
  const priceP = bandPricesFrom(cards.filter((c) => c.kind !== 'team'), form, ECON.playerBand, ECON.playerSkew, defenderIds);
  const targetPrice = { ...priceT, ...priceP };
  // Absent-jakso decay: age-groups that actually PLAYED a game this round. A player/goalie
  // whose group played but who didn't take the ice himself bleeds ECON.absentDecay toward the
  // floor (injured / quit → they don't sit at a high price forever). Player ages field a single
  // team, so an age-group match == the player's own team having played. Only on the FIRST
  // settlement (not a re-settle) so it can't compound, and only for cards with prior form (a
  // never-played new entrant holds its seed).
  const playedGroups = new Set((games || []).filter(hasResult).map((g) => groupOf(teamKey(g))));
  const playerFloor = ECON.playerBand[ECON.playerBand.length - 1];
  await upsertBatch(T.cards, cards.map((c) => {
    const bands = c.kind === 'team' ? ECON.band : ECON.playerBand;
    const old = Number(c.price);
    const isPlayer = c.kind === 'player' || c.kind === 'goalie';
    const absent = !wasSettled && isPlayer && form[c.rowKey] != null
      && !(c.rowKey in resJ) && !dressed.has(c.rowKey) && playedGroups.has(groupOf(c.sub || c.age || ''));
    // A card that hasn't played yet (no form — its team had no game / the player hasn't
    // scored) KEEPS its current price. Don't drift it toward the mid tier just because
    // OTHER cards played this round — that dropped e.g. an overridden star (Olander 60)
    // even though her team had no game. Only cards with real form reband.
    // Gradual: move at most priceStepCap coins toward the form target, so a card can't
    // jump min→max in one settle (appreciation is a slow skill play).
    const target = targetPrice[c.rowKey];
    const step = Math.max(-ECON.priceStepCap, Math.min(ECON.priceStepCap, target - old));
    // A card that neither scored NOR dressed this round (genuinely no game) doesn't DROP —
    // can't be marked down for a round you didn't play. But a card that DRESSED and blanked
    // (in `dressed`, not in resJ) CAN drop — playing and producing nothing is a real result.
    // Fixes the inversion where "play + score a little" priced below "play + blank" (both
    // were shielded before because the guard only saw points, not who took the ice).
    const price = absent ? Math.max(playerFloor, old - ECON.absentDecay) // played no game while his team did → decay toward floor
      : form[c.rowKey] == null ? old
      : (!(c.rowKey in resJ) && !dressed.has(c.rowKey) && step < 0) ? old
      : old + step;
    return {
      // Spread the existing card FIRST so settle preserves fields it doesn't rewrite —
      // notably `position`/`posOverride` (Jopox defender tag): a Replace-upsert would else
      // WIPE them (masked only by the hourly reconcile), breaking the defender multiplier's
      // card-secondary fallback + defense bonus right after a manual settle. Same pattern as
      // liveReband's `{ ...c, ... }`. The volatile fields below all override the spread.
      ...c,
      partitionKey: seasonId, rowKey: c.rowKey, kind: c.kind, name: c.name, sub: c.sub || '',
      teamKey: c.teamKey || '', personName: c.personName || '', age: c.age || '',
      band: bandNameOf(price, bands), price, ownerCount: ownerCount[c.rowKey] || 0,
      lastPts: resJ[c.rowKey] || 0, seasonPts: Math.round((sums[c.rowKey] || 0) * 10) / 10,
      trend: price > old ? 'up' : price < old ? 'down' : '',
      // U5: settled price is the new anchor → reset the live price/trend to it (the
      // next in-progress round's liveReband moves livePrice away from here again).
      // liveRoundPts resets to 0 → the just-settled round's points live in lastPts.
      livePrice: price, liveTrend: '', liveRoundPts: 0,
      priorForm: c.priorForm ?? null,
      seedPrice: c.seedPrice != null ? c.seedPrice : c.price, seedBand: c.seedBand || c.band,
      photo: c.photo || '',
    };
  }));
  await inChunks(cards, 25, (c) => upsertEntity(T.cardHistory, {
    partitionKey: `${seasonId}|${c.rowKey}`, rowKey: String(round),
    price: cardMap[c.rowKey].price, band: cardMap[c.rowKey].band,
    pts: resJ[c.rowKey] || 0, ownerCount: ownerCount[c.rowKey] || 0,
  }));

  // F10: auto-award this round's top-1 prize voucher — but ONLY for rounds that
  // actually had games (empty windows award nothing). v2 (2026-07-19): round top:1
  // (was top:3 → ~54 prizes/season, too sponsor-heavy); season prizes stay top-3
  // (generated manually via scope:'season'). Idempotent (generateVouchers skips a prize
  // that already exists) and best-effort: prize generation must never break settlement,
  // so a failure here is swallowed and retried on the next settle.
  let vouchers = 0;
  if (games.length > 0) {
    try { const g = await generateVouchers(seasonId, { scope: 'round', round, top: 1 }); vouchers = g.created; }
    catch (e) { /* prizes are best-effort */ }
  }

  return { round, managers: roundRows.length, nextRound, vouchers };
}

// Reset EVERY card's market price back to its seed, clearing all live/trend state.
// Standings, points, owners and ownership are untouched — only the price ladder is
// rewound to the seed anchor. Use before a clean resettle: settleRound anchors each
// step on the CURRENT price (line ~886), so once earlier (buggy) rounds have moved a
// card, a plain resettle can't fully undo it — it steps from the moved price. Rewinding
// to seed first makes the following settleRound(0) a single clean value step from the
// same 40/etc. anchor for every card, restoring a consistent order.
async function resetPrices(seasonId) {
  const cards = await getCards(seasonId);
  let n = 0;
  await inChunks(cards, 25, async (c) => {
    const seedPrice = c.seedPrice != null ? Number(c.seedPrice) : Number(c.price);
    const seedBand = c.seedBand || c.band;
    await upsertEntity(T.cards, {
      ...c, price: seedPrice, band: seedBand,
      livePrice: seedPrice, liveTrend: '', trend: '',
    });
    n++;
  });
  return { reset: n };
}

// Zero every manager's transfersUsedThisRound for the active season — a one-time credit,
// NOT a squad/round rewind (their cards, captain, roundStart snapshot, prices, scores,
// predictions all stay untouched). Built 2026-09-03 to refund the whole league after a
// launch-week fix to WHEN transfers start counting (see saveSquad): tweaking a squad before
// any game had kicked off was wrongly burning one of the 5 free transfers under the old
// rule. Global squads query mirrors resetSim's "RowKey eq 'current'" scan, scoped to this
// season via the row's own seasonId (squads aren't partitioned by season).
async function resetTransfers(seasonId) {
  const squads = (await listEntities(T.squads, "RowKey eq 'current'")).filter((s) => s.seasonId === seasonId);
  let n = 0;
  for (const s of squads) {
    if (Number(s.transfersUsedThisRound) > 0) { await upsertEntity(T.squads, { ...s, transfersUsedThisRound: 0 }); n++; }
  }
  return { reset: n, checked: squads.length };
}

// Greedy squad pick for bots (budget + slots + max players), matching backtest.
function botSquad(cards, scoreFn) {
  const build = (order) => {
    const squad = []; let spent = 0, np = 0;
    for (const c of order) {
      if (squad.length >= ECON.squadSize) break;
      if (c.kind !== 'team' && np >= ECON.maxPlayers) continue;
      const reserve = (ECON.squadSize - squad.length - 1) * ECON.band[ECON.band.length - 1];
      if (c.price <= ECON.budget - spent - reserve) { squad.push(c); spent += c.price; if (c.kind !== 'team') np++; }
    }
    return squad;
  };
  const squad = build([...cards].sort((a, b) => scoreFn(b) - scoreFn(a)));
  // If the strategy can't afford a legal 5 (e.g. two top stars), fall back to the
  // cheapest feasible squad so no bot is ever skipped.
  return squad.length === ECON.squadSize ? squad : build([...cards].sort((a, b) => a.price - b.price));
}

// Create a handful of bot managers (fixed squads) so the leaderboard is populated.
async function seedBots(seasonId) {
  const cards = (await getCards(seasonId)).map((c) => ({ ...c, f: c.priorForm == null ? 0 : Number(c.priorForm), price: Number(c.price) }));
  // Deliberately distinct, feasible strategies so the leaderboard isn't a tie.
  const BOTS = [
    { id: 'bot-jaana', name: 'Jääkiekko-Jaana', pick: (c) => c.f },                              // chalk
    { id: 'bot-ville', name: 'Ahma_Ville', pick: (c) => c.f + (c.kind !== 'team' && c.price <= 40 ? 3 : 0) - (c.kind !== 'team' && c.price >= 50 ? 6 : 0) }, // budget players
    { id: 'bot-kalle', name: 'Kiekko-Kalle', pick: (c) => (c.kind === 'team' ? 100 : 0) + c.f },  // teams only
    { id: 'bot-pena', name: 'PuolustajaPena', pick: (c) => c.f * (c.price <= 20 ? 1.6 : 0.6) },   // cheap value
    { id: 'bot-salla', name: 'SyöttöSalla', pick: (c) => -Math.abs(c.f - 3) },                    // average cards
  ];
  let made = 0;
  for (const b of BOTS) {
    const squad = botSquad(cards, b.pick);
    if (squad.length < ECON.squadSize) continue;
    const captain = [...squad].sort((a, c) => c.f - a.f)[0];
    await upsertEntity(T.managers, { partitionKey: b.id, rowKey: 'profile', nickname: b.name, isBot: true, joinedAt: new Date().toISOString() });
    await upsertEntity(T.squads, {
      partitionKey: b.id, rowKey: 'current', seasonId, roundNo: 0,
      cards: JSON.stringify(squad.map((c) => ({ id: c.rowKey, buyPrice: c.price }))),
      captainId: captain.rowKey, transfersUsedThisRound: 0, updatedAt: new Date().toISOString(),
    });
    made++;
  }
  return { bots: made };
}

// Leaderboard (round or season) with nicknames.
// Rank map at the PREVIOUS point (for the leaderboard's up/down trend): the prior
// round's rank (round scope) or the cumulative-through-previous-round rank (season).
async function previousRankMap(seasonId, scope, round) {
  if (!(round > 0)) return null;
  if (scope === 'round') {
    const rows = await listByPartition(T.scores, `${seasonId}|${round - 1}`);
    const m = {};
    for (const r of rows) m[r.rowKey] = Number(r.rank) || 0;
    return m;
  }
  const totals = {};
  for (let j = 0; j <= round - 1; j++) {
    const rows = await listByPartition(T.scores, `${seasonId}|${j}`);
    for (const r of rows) totals[r.rowKey] = (totals[r.rowKey] || 0) + (Number(r.total) || 0);
  }
  const arr = Object.entries(totals).map(([userId, total]) => ({ userId, total })).sort((a, b) => b.total - a.total);
  const m = {};
  arr.forEach((r, i) => { m[r.userId] = i + 1; });
  return m;
}

// All settled rounds (newest first) for the ranking all-rounds tab: each with
// its winner and, if authed, the signed-in manager's points/rank that round.
async function getRoundList(seasonId, userId) {
  const rounds = await getRounds(seasonId);
  const settings = scheduleSettings(rounds);
  const managers = await listManagers();
  const nick = {};
  for (const m of managers) nick[m.userId] = m.nickname;
  const out = [];
  for (const j of rounds) {
    const no = Number(j.rowKey);
    const settled = j.status === 'settled';
    let winner = null, me = null;
    if (settled) {
      const rows = await listByPartition(T.scores, `${seasonId}|${no}`);
      const w = rows.find((r) => Number(r.rank) === 1);
      winner = w ? { nickname: nick[w.rowKey] || 'Pelaaja', total: Number(w.total) || 0 } : null;
      const meRow = userId ? rows.find((r) => r.rowKey === userId) : null;
      me = meRow ? { total: Number(meRow.total) || 0, rank: Number(meRow.rank) || 0 } : null;
    }
    // Every round now carries its games (played OR upcoming) so the schedule is visible
    // at any time — not just after a round settles.
    const games = shapeGamesForClient(await getRoundGames(seasonId, no, j));
    out.push({
      no, startDate: j.startDate || '', endDate: j.endDate || '',
      status: j.status || 'open', settled, winner, me, games, merged: !!j.merged,
      provisional: !!j.merged && !settings.choices[j.startDate] && helsinkiMs(j.startDate) > Date.now() + 86400000,
      // Played but waiting for late results: the list must not label it "Tulossa".
      pending: j.status === 'pending',
      settleDeadline: j.settleDeadline || null,
    });
  }
  return out.sort((a, b) => a.no - b.no);
}

async function getLeaderboard(seasonId, scope, round) {
  const rows = scope === 'season'
    ? await listByPartition(T.seasonScores, seasonId)
    : await listByPartition(T.scores, `${seasonId}|${round}`);
  const managers = await listManagers();
  const nick = {};
  for (const m of managers) nick[m.userId] = m.nickname;
  const prev = await previousRankMap(seasonId, scope, round);
  // Manager avatars from their profile (null → the client shows initials; bots have none).
  const ids = [...new Set(rows.map((r) => r.rowKey))];
  const profiles = await Promise.all(ids.map((id) => getEntity('Users', id, 'profile').catch(() => null)));
  const avatarById = {};
  ids.forEach((id, i) => { avatarById[id] = avatarUrl(id, profiles[i]); });
  return rows
    .map((r) => {
      const rank = Number(r.rank) || 0;
      const pr = prev && prev[r.rowKey] != null ? prev[r.rowKey] : null;
      // delta > 0 = climbed (rank number went down); < 0 = dropped; null = no history.
      return { userId: r.rowKey, nickname: nick[r.rowKey] || 'Pelaaja', avatar: avatarById[r.rowKey] || null, total: Number(r.total) || 0, rank, delta: pr != null ? pr - rank : null };
    })
    .sort((a, b) => a.rank - b.rank);
}

// Per-card LIVE points for a round from the games PLAYED so far (date ≤ sim), intrinsic
// (no captain 2×). The heavy part is computeRoundResults (box scores) → memoised 30 s
// per (season|round|sim day), shared by liveReband + the read endpoints so the market
// list / card page compute live points ON DEMAND (fresh on every view) rather than
// waiting for the tick to persist them. A played team that lost is present with 0.
const _liveCardPts = { key: null, at: 0, data: null };
async function liveRoundCardPoints(seasonId, round) {
  const season = await getEntity(T.season, 'season', seasonId);
  const simDate = season && season.simMode ? season.simDate : null;
  const key = `${seasonId}|${round}|${simDate || 'wall'}`;
  if (_liveCardPts.key === key && Date.now() - _liveCardPts.at < 30000) return _liveCardPts.data;
  const { perGame, gameList } = await computeRoundResults(seasonId, round);
  const isPlayed = (g) => hasResult(g) && kickedOff(g, simDate);
  const played = gameList.filter(isPlayed);
  const pts = {};
  for (const g of played) { const pg = perGame[g.gameId] || {}; for (const [id, p] of Object.entries(pg)) pts[id] = (pts[id] || 0) + p; }
  for (const id of Object.keys(pts)) pts[id] = Math.round(pts[id] * 10) / 10;
  const out = { pts, played: played.length };
  _liveCardPts.key = key; _liveCardPts.at = Date.now(); _liveCardPts.data = out;
  return out;
}

// LIVE reband (U5): move each card's DISPLAY/trade price toward its form target
// mid-round, so the market feels alive between settlements. ANCHORED + IDEMPOTENT:
//   livePrice = settledPrice + clamp(target − settledPrice, ±priceStepCap)
// where `target` uses the SAME bandPricesFrom math as settlement but on a form that
// INCLUDES the current round's PLAYED games (per-game points, played = date ≤ sim).
// Because the settled `price` is frozen for the whole round it IS the anchor — no
// extra field needed — and when the round's last game is played liveForm == cumForm
// so livePrice == the eventual settled price (proven by test-live-reprice). Writes
// ONLY livePrice/liveTrend (settled `price` and the whole settlement path untouched
// → the running economy can't break). No-op until a game has actually been played.
async function liveReband(seasonId, round) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) return { moved: 0 };
  const { pts: liveRes, played } = await liveRoundCardPoints(seasonId, round);
  if (!played) return { moved: 0 }; // round not started scoring yet → leave livePrice = price (settlement reset)

  // settled sums/counts for rounds 0..round-1 (cumulative avg base, same as cumForm)
  const sums0 = {}, counts0 = {};
  for (let j = 0; j < round; j++) {
    const r = await getResults(seasonId, j);
    for (const [id, pts] of Object.entries(r)) { sums0[id] = (sums0[id] || 0) + pts; counts0[id] = (counts0[id] || 0) + 1; }
  }
  const dressed = await dressedCardIds(seasonId, round); // played (in lineup) but 0 pts → still ranks
  // liveForm = cumulative avg/round INCLUDING this round. A DRESSED-but-blanked card counts
  // this round as a 0-point round (so it ranks/drops), not "no form" (which would shield it).
  const form = {};
  const ids = new Set([...Object.keys(sums0), ...Object.keys(liveRes), ...dressed]);
  for (const id of ids) {
    const scored = Object.prototype.hasOwnProperty.call(liveRes, id);
    const playedThis = scored || dressed.has(id);
    const s = (sums0[id] || 0) + (scored ? liveRes[id] : 0);
    const c = (counts0[id] || 0) + (playedThis ? 1 : 0);
    form[id] = c ? s / c : null;
  }

  const cards = await getCards(seasonId);
  // Trade-lock release marker: `pricedThrough` = the latest PLAYED (result-in) game of the
  // card's team that THIS reband has now priced into livePrice. saveSquad frees a card once
  // its just-started game's date is ≤ pricedThrough — i.e. the price has caught up with the
  // performance. (A card whose game kicked off but whose result isn't yet priced stays locked
  // so no one can trade on a move they already know is coming.) Per team → applied per card.
  const rgames = await getRoundGames(seasonId, round);
  const pricedByTeam = {};
  for (const g of rgames) { if (!hasResult(g)) continue; const tk = teamKey(g); const d = String(g.date); if (!pricedByTeam[tk] || d > pricedByTeam[tk]) pricedByTeam[tk] = d; }
  const defenderIds = await defenderCardIds(seasonId, round); // RX: price defenders within their class
  const priceT = bandPricesFrom(cards.filter((c) => c.kind === 'team'), form, ECON.band);
  const priceP = bandPricesFrom(cards.filter((c) => c.kind !== 'team'), form, ECON.playerBand, ECON.playerSkew, defenderIds);
  const targetPrice = { ...priceT, ...priceP };
  const cap = ECON.priceStepCap;
  let moved = 0;
  const batch = cards.map((c) => {
    const anchor = Number(c.price); // settled price = round-start anchor (frozen this round)
    const target = targetPrice[c.rowKey];
    // only cards with real form this round move; others sit at the settled price
    const step = Math.max(-cap, Math.min(cap, target - anchor));
    // Don't drop a card that neither scored NOR dressed this round (genuinely no game). A
    // card that DRESSED but blanked CAN drop — playing and doing nothing is a real result.
    const playedThis = Object.prototype.hasOwnProperty.call(liveRes, c.rowKey);
    const livePrice = form[c.rowKey] == null ? anchor
      : (!playedThis && !dressed.has(c.rowKey) && step < 0) ? anchor
      : anchor + step;
    const liveTrend = livePrice > anchor ? 'up' : livePrice < anchor ? 'down' : '';
    if (livePrice !== anchor) moved++;
    // this round's live points for the card (intrinsic, no captain 2×) → the market
    // list + card page can show the CURRENT round instead of only the last settled one.
    // pricedThrough: the latest played game of THIS card's team now baked into livePrice →
    // frees the card for trading once its kicked-off game is priced (see isCardTradeLocked).
    const pricedThrough = pricedByTeam[cardTeamKeyOf(c)] || c.pricedThrough || '';
    return { ...c, livePrice, liveTrend, liveRoundPts: Math.round((liveRes[c.rowKey] || 0) * 10) / 10, pricedThrough };
  });
  await upsertBatch(T.cards, batch);
  return { moved, played };
}

// LIVE provisional standings for an IN-PROGRESS round — "what the round leaderboard
// would be if it ended now". Uses the SAME rolling-lock + captain + prediction +
// penalty scoring as settleRound (shared primitives computeRoundResults/effectiveSquad/
// roundCaptainOf/predictionBonus), but computed on the fly from the games PLAYED so far
// (date ≤ sim day) and NOTHING persisted → live == final once the round settles (proven
// by test-live-ranking.js). The heavy part (box-score fetch in computeRoundResults) is
// memoised per sim day (30 s) since all managers share it. Row shape mirrors getLeaderboard.
const _liveCache = { key: null, at: 0, data: null };
async function getLiveLeaderboard(seasonId, round) {
  const season = await getEntity(T.season, 'season', seasonId);
  const simDate = season && season.simMode ? season.simDate : null;
  const key = `${seasonId}|${round}|${simDate || 'live'}`;
  if (_liveCache.key === key && Date.now() - _liveCache.at < 30000) return _liveCache.data;

  const { perGame, gameList } = await computeRoundResults(seasonId, round);
  const isPlayed = (g) => hasResult(g) && kickedOff(g, simDate);
  const playedGames = gameList.filter(isPlayed);
  const gameMap = {};
  for (const g of gameList) gameMap[g.gameId] = g;

  const managers = await listManagers();
  const scored = [];
  for (const m of managers) {
    const sq = await getSquad(m.userId);
    if (!sq || !sq.cards || !sq.cards.length) continue; // no squad → unranked (as in settlement)
    const ids = sq.cards.map((c) => c.id);
    const captainId = sq.captainId;
    const lineups = await getLineupsMap(seasonId, m.userId);
    const roundCaptain = roundCaptainOf(lineups, round, captainId);
    let total = 0;
    for (const g of playedGames) {
      const pg = perGame[g.gameId]; if (!pg) continue;
      const { ids: effIds } = effectiveSquad(g, lineups, ids, captainId);
      for (const id of effIds) { const pts = pg[id]; if (!pts) continue; total += id === roundCaptain ? pts * 2 : pts; }
    }
    const pred = await getEntity(T.predictions, `${seasonId}|${round}`, m.userId);
    if (pred && pred.gameId && playedGames.some((g) => String(g.gameId) === String(pred.gameId))) {
      total += predictionBonus({ gameId: pred.gameId, homeGoals: pred.homeGoals, awayGoals: pred.awayGoals }, gameMap[pred.gameId]);
    }
    // Same source as settlement (see transfersUsedInRound): once a manager has saved for a
    // later round their squad row no longer carries this round's counter.
    const penaltyUsed = (sq && Number(sq.roundNo) === round)
      ? (Number(sq.transfersUsedThisRound) || 0)
      : await transfersUsedInRound(seasonId, m.userId, round);
    const penalty = ECON.transferPenalty * Math.max(0, penaltyUsed - ECON.transfersPerRound);
    scored.push({ userId: m.userId, nickname: m.nickname, total: Math.round((total - penalty) * 10) / 10 });
  }
  // Same rank rule as settleRound: sort desc, rank = index + 1.
  scored.sort((a, b) => b.total - a.total);
  scored.forEach((r, i) => { r.rank = i + 1; });
  const profiles = await Promise.all(scored.map((r) => getEntity('Users', r.userId, 'profile').catch(() => null)));
  const rows = scored.map((r, i) => ({ userId: r.userId, nickname: r.nickname || 'Pelaaja', avatar: avatarUrl(r.userId, profiles[i]) || null, total: r.total, rank: r.rank, delta: null }));

  const out = { rows, playedGames: playedGames.length };
  _liveCache.key = key; _liveCache.at = Date.now(); _liveCache.data = out;
  return out;
}

// A manager's standing: current-round points+rank + season total+rank.
async function getStanding(seasonId, round, userId) {
  const [jRow, sRow] = await Promise.all([
    getEntity(T.scores, `${seasonId}|${round}`, userId),
    getEntity(T.seasonScores, seasonId, userId),
  ]);
  return {
    roundPts: jRow ? Number(jRow.total) : null,
    roundRank: jRow ? Number(jRow.rank) : null,
    seasonPts: sRow ? Number(sRow.total) : null,
    seasonRank: sRow ? Number(sRow.rank) : null,
  };
}

// --- M3: games + predictions (Veikkaus) ---

async function loadGames(seasonId, gamesByRound) {
  let rows = 0;
  for (const [j, arr] of Object.entries(gamesByRound || {})) {
    const existing = await getEntity(T.rounds, seasonId, String(j));
    const ents = (arr || []).map((g) => ({
      partitionKey: gamesKey(seasonId, existing || { rowKey: j }), rowKey: String(g.gameId),
      home: g.home, away: g.away, ahmaHome: !!g.ahmaHome,
      homeLogo: g.homeLogo || '', awayLogo: g.awayLogo || '',
      homeGoals: g.homeGoals, awayGoals: g.awayGoals, date: g.date || '', level: g.level || '',
    }));
    await upsertBatch(T.games, ents); rows += ents.length;
  }
  return { rounds: Object.keys(gamesByRound || {}).length, rows };
}

async function getRoundGames(seasonId, round, knownRound) {
  const r = knownRound || await getEntity(T.rounds, seasonId, String(round));
  const key = gamesKey(seasonId, r || { rowKey: round });
  let rows = await listByPartition(T.games, key);
  if (r && rows.length !== r.fixtureCount && (r.gamesKey || !rows.length)) {
    const current = await getEntity(T.rounds, seasonId, String(round));
    if (current && gamesKey(seasonId, current) !== key) rows = await listByPartition(T.games, gamesKey(seasonId, current));
  }
  return rows.map((g) => ({
    gameId: g.rowKey, home: g.home, away: g.away, ahmaHome: !!g.ahmaHome,
    homeLogo: g.homeLogo || '', awayLogo: g.awayLogo || '',
    homeGoals: g.homeGoals, awayGoals: g.awayGoals, date: g.date, level: g.level,
    // team ids (from the schedule sync) needed to fetch a box score; '' for legacy rows
    homeTeamId: g.homeTeamId || '', awayTeamId: g.awayTeamId || '', levelId: g.levelId || '',
  })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

// ===== ROLLING LOCK (Phase 3): a game's deadline = its kickoff. A manager's squad
// for a game is the snapshot frozen at that game's kickoff, else the current squad
// (no snapshot ⇒ no edit happened after the kickoff ⇒ the current squad IS what
// stood at kickoff). Snapshots are insert-once = immutable → re-settle is stable. =====

// A game's kickoff key for the Lineups snapshot — sortable + table-safe: date-time
// with the space→T and colons dropped ("2026-01-15 18:30" → "2026-01-15T1830").
const kickoffKey = (date) => String(date || '').trim().replace(' ', 'T').replace(/:/g, '');

// The round-captain-lock rowKey in AhmaliigaLineups — distinct from kickoff keys
// (which contain dashes + 'T'), so it never collides.
const captainKey = (round) => `CAP-${round}`;
// The captain frozen for the whole round (locked at its first kickoff), else the
// current/fallback captain (before any game has started).
const roundCaptainOf = (lineupsMap, round, fallback) => {
  const lock = lineupsMap && lineupsMap[captainKey(round)];
  return lock && lock.captainId ? lock.captainId : (fallback || null);
};

// Has a game kicked off? This is the ROLLING-LOCK clock (freeze squad/captain at kickoff,
// before any result), so it is time-based — not result-based.
// REAL clock: the actual per-game Helsinki kickoff. The live season also carries simMode
// with a day-granular simDate (used only for round bookkeeping/settlement); if we honoured
// THAT here the captain/lineup would lock at MIDNIGHT of the game day, not at kickoff — the
// bug where "kapteenia ei saa vaihtaa vaikka peli alkaa vasta illalla". A pure replay
// (simMode WITHOUT realClock) still locks by sim day.
function gameStarted(game, season) {
  const realClock = !!(season && (season.realClock === true || season.realClock === 'true'));
  const simDate = (season && season.simMode && !realClock) ? season.simDate : null;
  return kickedOff(game, simDate);
}

// ===== TRADE LOCK (price-timing fairness) =====
// A card is locked for BUYING/SELLING while one of its team's round games has KICKED OFF
// (timezone-correct via gameStarted → helsinkiMs / sim clock) but that game's RESULT is not
// yet priced into the card's livePrice. liveReband stamps `card.pricedThrough` = the latest
// PLAYED game date it priced; a card frees once its kicked-off game's date ≤ pricedThrough —
// i.e. the price has caught up with the on-ice performance and there's nothing left to
// front-run. Centralised so saveSquad and any read agree on ONE definition.
function cardTeamKeyOf(card) {
  if (!card) return '';
  if (card.kind === 'team') return card.teamKey || String(card.rowKey || card.id || '').replace(/^T:/, '');
  return card.sub || card.teamKey || '';
}
// teamKey -> [{ date, finished }] for the round's games that have already kicked off.
function lockGamesByTeam(season, roundGames) {
  const byTeam = {};
  for (const g of roundGames || []) {
    if (!gameStarted(g, season)) continue;
    const tk = teamKey(g);
    (byTeam[tk] = byTeam[tk] || []).push({ date: String(g.date), finished: hasResult(g) });
  }
  return byTeam;
}
// Is this card frozen for trading right now? `byTeam` = lockGamesByTeam(...).
function isCardTradeLocked(card, byTeam) {
  const gs = byTeam[cardTeamKeyOf(card)];
  if (!gs || !gs.length) return false;
  const pt = String((card && card.pricedThrough) || '');
  // locked if any kicked-off game is (a) still in progress, or (b) finished but not yet
  // priced into this card (its date is beyond what the last reband stamped).
  return gs.some((g) => !g.finished || g.date > pt);
}

// One frozen snapshot per (manager, kickoff moment). Insert-once — never overwrite,
// so the squad as it stood at a game's kickoff stays immutable.
function lineupRow(seasonId, userId, key, kickoff, round, ids, captainId) {
  return {
    partitionKey: `${seasonId}|${userId}`, rowKey: key, kickoff: kickoff || '', round,
    cards: JSON.stringify(ids || []), captainId: captainId || '', frozenAt: new Date().toISOString(),
  };
}
async function freezeLineup(seasonId, userId, key, kickoff, round, ids, captainId) {
  const pk = `${seasonId}|${userId}`;
  if (await getEntity(T.lineups, pk, key)) return false;
  await upsertEntity(T.lineups, lineupRow(seasonId, userId, key, kickoff, round, ids, captainId));
  return true;
}

// Freeze games of `round` that have no snapshot yet for this manager, using the
// given squad. Lazily on edit → only ALREADY-STARTED games (pre-edit squad); at
// settlement → `all` freezes every game (the round is being finalised) so re-settle
// reads only snapshots.
async function freezeStartedGames(season, round, userId, ids, captainId, gamesArg, all) {
  const games = gamesArg || (await getRoundGames(season.rowKey, round));
  let n = 0, anyStarted = false;
  for (const g of games) {
    if (!all && !gameStarted(g, season)) continue;
    anyStarted = true;
    if (await freezeLineup(season.rowKey, userId, kickoffKey(g.date), g.date, round, ids, captainId)) n++;
  }
  // Lock the round captain at the FIRST kickoff (insert-once, key `CAP-<round>`) so it
  // can't be switched per-game later (games aren't simultaneous → that was exploitable).
  if (anyStarted) await freezeLineup(season.rowKey, userId, captainKey(round), '', round, [], captainId);
  return n;
}

// All of a manager's frozen snapshots for a season → { kickoffKey: {ids, captainId} }.
async function getLineupsMap(seasonId, userId) {
  const rows = await listByPartition(T.lineups, `${seasonId}|${userId}`);
  const map = {};
  for (const r of rows) {
    let ids = []; try { ids = JSON.parse(r.cards || '[]'); } catch { ids = []; }
    map[r.rowKey] = { ids, captainId: r.captainId || null };
  }
  return map;
}

// The effective squad for one game: the snapshot frozen at its kickoff, else the
// fallback (current) squad.
function effectiveSquad(game, lineupsMap, fallbackIds, fallbackCaptain) {
  const snap = lineupsMap[kickoffKey(game.date)];
  if (snap) return { ids: snap.ids || [], captainId: snap.captainId || null };
  return { ids: fallbackIds || [], captainId: fallbackCaptain || null };
}

// ===== LIVE (Phase 2): compute results at runtime from tulospalvelu instead of a
// precomputed results-<season>.json. See scoring.js + roundResults.js. =====

const FRIENDLY_RE = /harjoitus/i;
// U9/U10 Leijonaliiga is a no-result format: the league deliberately records no scores.
// Verified over the whole 2025-26 season — 84 games, not one marked finished and not one
// score — while every series from U11 up recorded 100 %. Such a game can never produce a
// point, so it has no business in a fantasy league: it would only spawn team cards that sit
// at their seed price forever and trap whoever buys one. Excluded from Ahmaliiga ONLY —
// the fixtures stay in the season cache and on the Ottelut pages.
const NO_RESULT_RE = /leijonaliiga/i;
// Pienpelit (small-area games): the same no-result problem, but the flag is PER GAME,
// so it cannot be expressed as a level regex. U9/U10 are 100 % small-area (already
// caught by NO_RESULT_RE above), while U11/U12 run BOTH kinds in one series - the pair
// plays a normal game and a small-area game on the same day against the same opponent.
// Measured over 2026-27: small-area 2 results in 29 played (7 %), everything else
// 129/129 (100 %). A card can score nothing from these, so they are excluded - the same
// reasoning that already excludes Leijonaliiga. The flag comes from the Worker's
// buildExtGame (tulospalvelu SmallAreaGame). Excluded from Ahmaliiga ONLY: the fixtures
// stay in the season cache and on the Ottelut pages.
const isSmallArea = (g) => !!g.smallArea;

function scheduleSettings(rounds) {
  return { enabled: true, limit: 3, choices: {}, history: [],
    ...JSON.parse(rounds[0]?.scheduleJson || '{}') };
}

function scheduleView(season, rounds) {
  if (!season || !canPlan(season)) return null;
  const settings = scheduleSettings(rounds);
  const now = Date.now();
  return { ...settings, rounds: rounds.filter(r => editable(r, season, now, helsinkiMs)).map(r => ({
    start: r.startDate, end: r.endDate, no: Number(r.rowKey), merged: !!r.merged,
    count: r.fixtureCount, choice: settings.choices[r.startDate] || 'auto',
  })) };
}

function changeSchedule(settings, change, season, rounds, now) {
  if (!change) return;
  if (!canPlan(season) || change.season !== season.rowKey || change.revision !== settings.revision)
    throw badRequest('Ohjelma on muuttunut. Päivitä näkymä.');
  if (change.mode === 'settings') {
    if (!Number.isInteger(change.limit) || change.limit < 0 || change.limit > 99 || typeof change.enabled !== 'boolean')
      throw badRequest('Anna ottelurajaksi kokonaisluku 0–99.');
    settings.limit = change.limit;
    settings.enabled = change.enabled;
    return;
  }
  const i = rounds.findIndex(r => r.startDate === change.start);
  const r = rounds[i], next = rounds[i+1];
  if (!r || !editable(r, season, now, helsinkiMs)) throw badRequest('Jakso on jo vahvistettu.');
  const choices = settings.choices;
  if (change.mode === 'auto') delete choices[r.startDate];
  else if (change.mode === 'lock') choices[r.startDate] = r.merged ? 'merge' : 'single';
  else if (change.mode === 'split' && r.merged) choices[r.startDate] = 'single';
  else if (change.mode === 'merge' && !r.merged && next && !next.merged && !choices[next.startDate])
    choices[r.startDate] = 'merge';
  else throw badRequest('Tätä jaksoa ei voi yhdistää tai erottaa.');
}

const gamesKey = (id, r) => r.gamesKey || id + '|' + r.rowKey;
const gameIdentity = rows => JSON.stringify(rows.map(({ partitionKey, timestamp, etag, ...g }) =>
  Object.entries(g).sort(([a],[b]) => a.localeCompare(b))).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));

// Stage only changed fixture sets. Publish pointers, dates, settings and deletions
// in one conditional Azure transaction so readers never see half a calendar.
async function publishSchedule(id, previous, rounds, byPart, oldGames, settings, now) {
  const events = [];
  const before = new Map(previous.map(r => [r.startDate, r]));
  const after = new Map(rounds.map(r => [r.startDate, r]));
  for (const r of previous) if (r.merged && !after.get(r.startDate)?.merged)
    events.push('Erotettu ' + r.startDate + ' – ' + r.endDate);
  const oldDates = new Map(oldGames.flat().map(g => [g.rowKey, g.date]));
  const actions = [], obsolete = [], uploads = [];
  const revision = crypto.randomUUID();
  for (const [i,r] of rounds.entries()) {
    const old = previous[i];
    if (r.merged && !before.get(r.startDate)?.merged) events.push('Yhdistetty ' + r.startDate + ' – ' + r.endDate);
    const rows = byPart[id + '|' + i] || [];
    const key = old ? gamesKey(id,old) : id + '|' + i;
    const patch = { partitionKey: id, rowKey: String(i) };
    if (!old || old.startDate !== r.startDate || old.endDate !== r.endDate) {
      Object.assign(patch, { startDate: r.startDate, endDate: r.endDate, merged: !!r.merged, status: 'open', predictGameId: '' });
    }
    if (r.status !== 'settled') {
      for (const g of rows) {
        const date = oldDates.get(g.rowKey);
        if (date && date !== g.date) events.push((g.home + ' – ' + g.away).slice(0,90) + ' ' + date + ' → ' + g.date);
      }
      if (old?.fixtureCount !== rows.length) patch.fixtureCount = rows.length;
      if (!old || gameIdentity(oldGames[i]) !== gameIdentity(rows)) {
        patch.gamesKey = id + '|' + i + '|' + revision;
        if (old) obsolete.push(key);
        if (rows.length) uploads.push(rows.map(g => ({ ...g, partitionKey: patch.gamesKey })));
      }
    }
    if (i === 0 || Object.keys(patch).length > 2)
      actions.push(old ? ['update', patch, 'Merge', { etag: old.etag }] : ['create', patch]);
  }
  for (const r of previous.slice(rounds.length)) {
    actions.push(['delete', { partitionKey: id, rowKey: r.rowKey }, { etag: r.etag }]);
    obsolete.push(gamesKey(id,r));
  }
  if (!actions.length || actions.length > 100) throw badRequest('Tarkista kauden jaksojen määrä.');
  settings.lastSync = new Date(now).toISOString();
  settings.revision = revision;
  settings.history = [...events.map(text => ({ at: settings.lastSync, text })), ...settings.history].slice(0,30);
  actions[0][1].scheduleJson = JSON.stringify(settings);
  await inChunks(uploads, 5, rows => upsertBatch(T.games, rows));
  try {
    await transact(T.rounds, actions);
  } catch (e) {
    // Only clean staged batches on a definitive rejection. A timeout may have committed.
    if ([409, 412].includes(e.statusCode)) {
      await inChunks(uploads, 5, rows => clearPartition(T.games, rows[0].partitionKey).catch(() => {}));
      throw badRequest('Ohjelma muuttui päivityksen aikana. Päivitä näkymä ja yritä uudelleen.');
    }
    throw e;
  }
  await inChunks(obsolete, 5, pk => clearPartition(T.games, pk).catch(() => {}));
}

async function syncSeasonGames(seasonId, change) {
  const data = await workerGet(`/getSeasonGames?season=${encodeURIComponent(seasonId)}`);
  const all = (data && data.games) || [];
  const season = await getEntity(T.season, 'season', seasonId);
  // v2 live preseason beta: a season flagged `includeFriendlies` is FRIENDLY-ONLY — it keeps
  // ONLY harjoituspelit (level/league name contains "harjoitus") and drops every league game.
  // This is what bounds the beta: the junior series (alkusarja/jatkosarja/karsinta/playoffs +
  // the men's Edustus games) are NOT "harjoitus" → excluded, so only the pre-season friendlies
  // score. The real season leaves the flag off → the inverse: friendlies dropped, series kept.
  const keepFriendlies = !!(season && (season.includeFriendlies === true || season.includeFriendlies === 'true'));
  // `includeAll` overrides the friendly/series split → keep EVERY game (series + friendlies +
  // playoffs all score). Used by the real season when both are wanted.
  const keepAll = !!(season && (season.includeAll === true || season.includeAll === 'true'));
  // A GENERATED/live season (roundGen) keeps UPCOMING (unplayed) games too — the schedule
  // + team-card pool need the whole fixture list ("start date + any later game in tulos-
  // palvelu"). The round windows bound the range, and scoring (computeRoundPoints) skips a
  // game with no result. A replay keeps only COMPLETED games (finished>0 with a score).
  const storeUnplayed = !!(season && (season.roundGen === true || season.roundGen === 'true'));
  const games = all.filter((g) => {
    // completed = regulation (1) / overtime (2) / shootout (3); 0 = no result yet, or the
    // U9-U10 Leijonaliiga no-score format. `== 1` DROPPED every OT/shootout game before.
    if (NO_RESULT_RE.test(g.league || '') || NO_RESULT_RE.test(g.level || '')) return false;
    if (isSmallArea(g)) return false;
    const isFriendly = FRIENDLY_RE.test(g.league || '') || FRIENDLY_RE.test(g.level || '');
    // keepAll = keep everything; else beta = friendly-ONLY, real season = series-only (drop friendlies).
    if (!keepAll && (keepFriendlies ? !isFriendly : isFriendly)) return false;
    if (storeUnplayed) return true;
    return Number(g.finished) > 0 && g.home_goals != null && g.away_goals != null;
  });
  let rounds = await getRounds(seasonId);
  const previous = rounds;
  const now = Date.now();
  const settings = scheduleSettings(previous);
  const planned = season && canPlan(season);
  changeSchedule(settings, change, season, rounds, now);
  if (!games.length || games.some(g => !g.id || !/^\d{4}-\d{2}-\d{2}/.test(g.date) ||
      !Number.isFinite(Date.parse(g.date.slice(0,10)))) || new Set(games.map(g => String(g.id))).size !== games.length)
    throw badRequest('Otteluohjelma on tyhjä tai virheellinen. Edellinen ohjelma säilytettiin.');
  const oldGames = [];
  if (planned) {
    await inChunks(previous.filter(r => r.status !== 'settled'), 6, async r => {
      oldGames[Number(r.rowKey)] = await listByPartition(T.games, gamesKey(seasonId,r));
    });
    const incoming = new Set(games.map(g => String(g.id)));
    const missing = oldGames.flat().filter(g => !incoming.has(g.rowKey));
    if (missing.length) {
      // A cancellation can disappear entirely. Require the same disappearance
      // in two independent source snapshots before removing a small number.
      const lost = missing.map(g => g.rowKey).sort().join(',');
      const prior = await getEntity(T.season, 'scheduleCheck', seasonId);
      if (missing.length > Math.max(2, oldGames.flat().length * 0.1) ||
          missing.some(g => g.homeGoals != null) || lost.length > 20000)
        throw badRequest('Otteluohjelmasta puuttuu pelejä. Tarkista tulospalvelu.');
      if (!prior || prior.lost !== lost || prior.snapshot === data.fetchedAt || !data.fetchedAt) {
        await upsertEntity(T.season, { partitionKey: 'scheduleCheck', rowKey: seasonId, lost, snapshot: data.fetchedAt || '' });
        throw badRequest('Otteluita puuttuu. Odotetaan seuraavaa tulospalvelun päivitystä.');
      }
    }
    if (missing.length || await getEntity(T.season, 'scheduleCheck', seasonId))
      await deleteEntity(T.season, 'scheduleCheck', seasonId);
    rounds = planSchedule(season, previous, games, settings, now, helsinkiMs);
  } else if (season && season.roundGen && (!keepFriendlies || keepAll)) {
    const last = games.reduce((m,g) => g.date.slice(0,10) > m ? g.date.slice(0,10) : m, '');
    rounds = await ensureRoundsCover(seasonId, last);
  }
  // Assign each game to the round whose WINDOW (startDate..endDate) holds its date —
  // matches the actual round boundaries (a floor-from-anchor could be a day off).
  const roundOfDay = (day) => { const r = rounds.find((j) => j.startDate <= day && day <= j.endDate); return r ? String(r.rowKey) : null; };
  const byPart = {};
  let skipped = 0;
  for (const g of games) {
    const day = String(g.date || '').slice(0, 10);
    const j = roundOfDay(day);
    if (j == null) { skipped++; continue; } // outside every round window
    const pk = `${seasonId}|${j}`;
    // tulospalvelu returns 0-0 for SCHEDULED games (finished 0), so goals-present ≠ played.
    // Only a completed game (finished 1/2/3 = regulation/OT/shootout) has a real score;
    // for everything else store NO goals so every downstream `homeGoals == null` guard
    // correctly reads "not played yet" (a future 0-0 must never score as a tie).
    const fin = Number(g.finished) || 0;
    const scored = fin > 0 && g.home_goals != null && g.away_goals != null;
    const row = {
      partitionKey: pk, rowKey: String(g.id),
      home: g.home, away: g.away, ahmaHome: !!g.ahmaHome,
      homeLogo: g.home_logo || '', awayLogo: g.away_logo || '',
      finished: fin,
      date: g.date || '', level: g.level || '',
      homeTeamId: String(g.homeTeamId || ''), awayTeamId: String(g.awayTeamId || ''), levelId: String(g.levelId || ''),
    };
    if (scored) { row.homeGoals = g.home_goals; row.awayGoals = g.away_goals; }
    (byPart[pk] = byPart[pk] || []).push(row);
  }
  if (planned) {
    if (!Object.keys(byPart).length) throw badRequest('Ei otteluita kauden ajalla.');
    await publishSchedule(seasonId, previous, rounds, byPart, oldGames, settings, now);
  } else {
    for (const r of rounds) {
      const pk = gamesKey(seasonId, r);
      const rows = (byPart[seasonId + '|' + r.rowKey] || []).map(g => ({ ...g, partitionKey: pk }));
      const ids = new Set(rows.map(g => g.rowKey));
      const stale = (await listByPartition(T.games, pk)).filter(g => !ids.has(g.rowKey));
      await upsertBatch(T.games, rows);
      await inChunks(stale, 10, g => deleteEntity(T.games, pk, g.rowKey));
    }
  }
  const upserted = Object.values(byPart).reduce((s, a) => s + a.length, 0);
  return { fetched: all.length, kept: games.length, upserted, skipped, rounds: Object.keys(byPart).length };
}

// Box score for one game via the Worker (permanently KV-cached → 1 tulospalvelu
// call per game ever). Needs the team ids from the sync; null if missing/failed.
async function fetchGameReport(g) {
  if (!g.homeTeamId || !g.awayTeamId) return null;
  const date = String(g.date || '').slice(0, 10);
  const q = `date=${encodeURIComponent(date)}&home=${encodeURIComponent(g.homeTeamId)}&away=${encodeURIComponent(g.awayTeamId)}&extId=${encodeURIComponent(g.gameId)}`;
  try { return await workerGet(`/getGameReport?${q}`); } catch { return null; }
}

// Compute a round's results at RUNTIME: the round's games (team cards) + box scores
// for player-eligible games (player/goalie cards). Same shape as getResultsFull.
// Season-scoped extra player-eligible ages (Set), e.g. {"U15"} for a test that cards a
// younger team. Empty for a normal season → the global U18+ line applies.
function extraAgesOf(season) {
  try { const a = JSON.parse((season && season.playerAges) || '[]'); return new Set(Array.isArray(a) ? a : []); }
  catch { return new Set(); }
}

// name→tagged position ({ posName: 'defender'|'forward'|'field'|'goalie' }) from the season's
// player cards — the fallback source for the defender bonus when the box score has no role.
async function buildCardPos(seasonId) {
  const map = {};
  for (const c of await getCards(seasonId)) {
    if (c.kind === 'player' || c.kind === 'goalie') map[posName(c.personName || c.name || '')] = c.position || 'field';
  }
  return map;
}

// Box-score player name → the actual card id. LIVE cards are Jopox-named (title case, e.g.
// "Lehtinen Eetu") while box-score scorer names are tulospalvelu UPPERCASE-last ("LEHTINEN
// Eetu"); both normalise to the same posName, so match on that. Falls back to "P:"+name so
// a replay (cards built FROM box scores) keeps identity behaviour. Without this the live
// pool scores 0 for every player (names never match the "P:"+name keys).
async function cardIdResolver(seasonId) {
  const byKey = {};
  for (const c of await getCards(seasonId)) {
    if (c.kind === 'player' || c.kind === 'goalie') byKey[posName(c.personName || c.name || String(c.rowKey).replace(/^P:/, ''))] = c.rowKey;
  }
  return (name) => byKey[posName(name)] || ('P:' + name);
}

// Card ids of players who DRESSED in any of the round's games — from the box-score rosters
// (getrosters), matched to cards by posName. Lets a card that PLAYED but scored 0 reband
// DOWN, while a card that didn't dress (genuinely no game) is still shielded from a drop.
// Fixes the perverse "play + blank → held, play + score → dropped below the blanks" inversion
// of a flat-seeded pool. Live pool only (replay/sim → empty set → reband unchanged).
async function dressedCardIds(seasonId, round) {
  const dressed = new Set();
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season || !season.livePool) return dressed;
  const games = await getRoundGames(seasonId, round);
  const extraAges = extraAgesOf(season);
  const isElig = (g) => isPlayerEligible(teamKey(g)) || extraAges.has(String(teamKey(g)).split(' ')[0]);
  // Order-INDEPENDENT name key (sorted words): the roster gives first/last separately and the
  // card name is "Last First", so a plain posName (no word sort) would miss the match.
  const sk = (s) => posName(s).split(' ').filter(Boolean).sort().join(' ');
  const byKey = {};
  for (const c of await getCards(seasonId)) {
    if (c.kind === 'player' || c.kind === 'goalie') { const k = sk(c.personName || c.name || String(c.rowKey).replace(/^P:/, '')); if (k) byKey[k] = c.rowKey; }
  }
  const eligible = games.filter(isElig).filter(hasResult);
  await inChunks(eligible, 6, async (g) => {
    const rep = await fetchGameReport(g);
    const side = g.ahmaHome ? 'home' : 'away';
    const players = (rep && rep.rosters && rep.rosters[side] && rep.rosters[side].players) || [];
    // A GOALIE counts as "dressed" only if he ACTUALLY PLAYED — i.e. appears in the MV
    // summary (goalies.keepers), not merely for being on the lineup sheet (role "MV"). A
    // backup goalie who dressed but never took the ice had NO chance to score, so charging
    // him a 0-point round (which drags his form avg → price down) is wrong. Field players
    // stay as-is: on the lineup = played shifts = a real 0 counts. keepers.name is
    // box-score "LAST First"; sk() is word-order-independent so it matches the roster's
    // separate first/last. (Live-only fn → offline validators unaffected.)
    const gkSide = ((rep && rep.goalies) || []).find((x) => x.side === side);
    const playedGk = new Set(((gkSide && gkSide.keepers) || []).map((k) => sk(k.name)));
    for (const p of players) {
      const key = sk(`${p.first || ''} ${p.last || ''}`);
      if ((p.role || '').toUpperCase() === 'MV' && !playedGk.has(key)) continue; // dressed backup GK, never played
      const id = byKey[key];
      if (id) dressed.add(id);
    }
  });
  return dressed;
}

// Which player/goalie CARDS are DEFENDERS, for the RX pricing model — resolved the SAME way
// as the (removed) defender scoring: box-score role is GROUND TRUTH (OP/VP → defender, an
// explicit forward/goalie role → not), and the card's Jopox position is the FALLBACK when the
// role is KP/empty. Aggregated across every played game 0..uptoRound; a card is a defender by
// PLURALITY of its appearances (stable vs a one-off mis-role). LIVE-only: a non-live season
// (replay/sim/test) has no lineups/roles → returns empty → bandPricesFrom prices everyone
// globally (byte-identical to the old model, so offline validators are unaffected).
async function defenderCardIds(seasonId, uptoRound) {
  const out = new Set();
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season || !season.livePool) return out;
  const sk = (s) => posName(s).split(' ').filter(Boolean).sort().join(' ');
  const cardBy = {}, posBy = {};
  for (const c of await getCards(seasonId)) {
    if (c.kind === 'player' || c.kind === 'goalie') { const k = sk(c.personName || c.name || String(c.rowKey).replace(/^[PG]:/, '')); if (k) { cardBy[k] = c.rowKey; posBy[k] = (c.posOverride || c.position || ''); } }
  }
  const extraAges = extraAgesOf(season);
  const isElig = (g) => isPlayerEligible(teamKey(g)) || extraAges.has(String(teamKey(g)).split(' ')[0]);
  const tally = {}; // cardId -> { def, other }
  for (let j = 0; j <= uptoRound; j++) {
    const games = (await getRoundGames(seasonId, j)).filter(isElig).filter(hasResult);
    await inChunks(games, 6, async (g) => {
      const rep = await fetchGameReport(g);
      const side = g.ahmaHome ? 'home' : 'away';
      const players = (rep && rep.rosters && rep.rosters[side] && rep.rosters[side].players) || [];
      for (const p of players) {
        const key = sk(`${p.first || ''} ${p.last || ''}`);
        const id = cardBy[key]; if (!id) continue;
        const role = (p.role || '').toUpperCase();
        let def;
        if (SCORING.defense.roles.includes(role)) def = true;   // ground truth: box-score OP/VP
        else if (role && role !== 'KP') def = false;            // ground truth: explicit forward/goalie
        else def = posBy[key] === 'defender';                   // fallback: card (Jopox) position
        const t = tally[id] || (tally[id] = { def: 0, other: 0 });
        if (def) t.def++; else t.other++;
      }
    });
  }
  for (const [id, t] of Object.entries(tally)) if (t.def > 0 && t.def >= t.other) out.add(id);
  return out;
}

// Manual card override (admin) — force a player card's position/kind against the Jopox
// roster, e.g. a goalie Jopox lists in a field group. `posOverride` sticks (reconcile
// prefers it), so a later reconcile never reverts it. Matches by name words (all present,
// case/order-insensitive on the words) → must be exactly one card.
async function overrideCardPosition(seasonId, query, { position, kind } = {}) {
  const words = posName(query).split(' ').filter(Boolean);
  if (!words.length) return { ok: false, error: 'name puuttuu.' };
  const matches = (await getCards(seasonId)).filter((c) => {
    if (c.kind === 'team') return false;
    const nm = posName(c.personName || c.name || '');
    return words.every((w) => nm.includes(w));
  });
  if (matches.length !== 1) {
    return { ok: false, error: `"${query}" → ${matches.length} osumaa`, candidates: matches.map((c) => c.name) };
  }
  const { etag, timestamp, ...clean } = matches[0];
  if (position) { clean.position = position; clean.posOverride = position; }
  if (kind) clean.kind = kind;
  await upsertEntity(T.cards, clean);
  return { ok: true, id: clean.rowKey, name: clean.name, kind: clean.kind, position: clean.position, posOverride: clean.posOverride };
}

// Admin: delete a card by id (e.g. a stale duplicate team card left over after a
// team-key alias). Refuses if anyone owns it (safe) — before launch ownerCount is 0.
// Also clears its price/points history partition.
async function deleteCard(seasonId, cardId) {
  const card = await getEntity(T.cards, seasonId, cardId);
  if (!card) return { ok: false, error: 'Korttia ei löydy: ' + cardId };
  if (Number(card.ownerCount) > 0) return { ok: false, error: `Kortilla on omistajia (${card.ownerCount}) — ei poisteta.` };
  await deleteEntity(T.cards, seasonId, cardId);
  await clearPartition(T.cardHistory, `${seasonId}|${cardId}`);
  return { ok: true, deleted: cardId, name: card.name };
}

// Per-game FROZEN defender-bonus position resolver. On the LIVE beta a played game's
// fallback position is LOCKED the first time the game is observed as played — so a
// later Jopox re-tag never rewrites an already-played game's points (a manager's shown
// points never change retroactively). The snapshot is the whole name→position map at
// lock time. Returns { get:(gameId)=>map, frozen:N }. For non-live (replay/sim/test)
// seasons this is a no-op: `liveCardPos` is used for every game, exactly as before.
async function loadFrozenPositions(seasonId, season, playedGameIds, liveCardPos) {
  if (!season || !season.livePool) return { get: () => liveCardPos, frozen: 0 };
  const snap = {};
  for (const r of await listByPartition(T.gameData, seasonId)) {
    if (r.pos == null) continue; // row may exist for other per-game data but not `pos` yet
    try { snap[r.rowKey] = JSON.parse(r.pos); } catch { /* ignore */ }
  }
  const toWrite = [];
  const now = new Date().toISOString();
  for (const gid of playedGameIds || []) {
    const k = String(gid);
    if (!snap[k]) { snap[k] = liveCardPos; toWrite.push({ partitionKey: seasonId, rowKey: k, pos: JSON.stringify(liveCardPos), posFrozenAt: now }); }
  }
  // MERGE (not Replace) so writing `pos` never clobbers other per-game fields on the row.
  for (let i = 0; i < toWrite.length; i += 100) {
    try { await transact(T.gameData, toWrite.slice(i, i + 100).map((e) => ['upsert', e, 'Merge'])); } catch { /* best-effort */ }
  }
  return { get: (gid) => snap[String(gid)] || liveCardPos, frozen: toWrite.length };
}

// Proactively lock the fallback position of every PLAYED game in the season — run by the
// hourly tick so a game freezes ~within the hour of being played even if no manager opened
// the app. Idempotent (only unfrozen games get written).
async function freezeGamePositions(seasonId, season) {
  if (!season || !season.livePool) return { frozen: 0, skipped: 'not-live' };
  const liveCardPos = await buildCardPos(seasonId);
  const played = [];
  for (const r of await getRounds(seasonId)) {
    for (const g of await getRoundGames(seasonId, Number(r.rowKey))) {
      if (hasResult(g)) played.push(g.gameId);
    }
  }
  const { frozen } = await loadFrozenPositions(seasonId, season, played, liveCardPos);
  return { frozen, played: played.length };
}

async function computeRoundResults(seasonId, round) {
  const season = await getEntity(T.season, 'season', seasonId);
  const extraAges = extraAgesOf(season);
  const games = await getRoundGames(seasonId, round);
  const isElig = (g) => isPlayerEligible(teamKey(g)) || extraAges.has(String(teamKey(g)).split(' ')[0]);
  const eligible = games.filter(isElig);
  const reports = {};
  await inChunks(eligible, 6, async (g) => { const r = await fetchGameReport(g); if (r) reports[g.gameId] = r; });
  const liveCardPos = await buildCardPos(seasonId); // name→tagged position (current)
  // FROZEN fallback positions: a played game's defender-bonus position is locked, so a
  // later re-tag never rewrites its points. `cardPos` is a (gameId)=>map resolver;
  // no-op (uses liveCardPos everywhere) for non-live seasons.
  const playedIds = games.filter(hasResult).map((g) => g.gameId);
  const { get: cardPos } = await loadFrozenPositions(seasonId, season, playedIds, liveCardPos);
  const resolveId = await cardIdResolver(seasonId); // bridge Jopox card names ↔ box-score names
  const { results, reasons } = computeRoundPoints({ games, reports, extraAges, cardPos, resolveId });
  // Per-game card points too, so settlement can attribute each game to the squad
  // frozen at ITS kickoff (rolling lock).
  const perGame = {};
  for (const g of games) {
    const rep = reports[g.gameId];
    perGame[g.gameId] = computeRoundPoints({ games: [g], reports: rep ? { [g.gameId]: rep } : {}, extraAges, cardPos, resolveId }).results;
  }
  return { results, reasons, perGame, gameList: games, games: games.length, reportsFetched: Object.keys(reports).length, eligible: eligible.length };
}

// Capture each Ahma team's kokoonpano from the round's game-report rosters (getrosters) —
// a byproduct of settlement. The roster comes per team-id, so peliryhmät (Oranssi/Musta)
// separate correctly (Jopox can't do that). Union-accumulated per team across the season
// (PK=season|teamKey, RK=normName), storing the SET of games each player dressed →
// idempotent on re-settle → gamesDressed + lastGame. Fetches a report per Ahma game; the
// player-eligible ones are already worker-cached from scoring, the younger teams' are
// cheap extra worker calls (bounded ~1/game/round). Best-effort — never blocks settlement.
async function captureRosters(seasonId, round) {
  const games = await getRoundGames(seasonId, round);
  const perTeam = {}; // teamKey -> [{ gameId, date, players:[{number,last,first,role}] }]
  await inChunks(games, 6, async (g) => {
    const rep = await fetchGameReport(g);
    const side = rep && rep.rosters ? (g.ahmaHome ? rep.rosters.home : rep.rosters.away) : null;
    const players = (side && side.players) || [];
    if (!players.length) return;
    const tk = teamKey(g);
    (perTeam[tk] = perTeam[tk] || []).push({ gameId: String(g.gameId), date: String(g.date || '').slice(0, 10), players });
  });
  const photoCache = {}; // subsiteId -> {normName: photoUrl} (Jopox age-group rosters; older teams only)
  for (const [tk, sightings] of Object.entries(perTeam)) {
    const pk = `${seasonId}|${tk}`;
    const existing = {};
    for (const r of await listByPartition(T.rosters, pk)) existing[r.rowKey] = r;
    const touched = {};
    for (const s of sightings) {
      for (const p of s.players) {
        const full = `${p.last || ''} ${p.first || ''}`.trim();
        const rk = normName(full);
        if (!rk) continue;
        const cur = touched[rk] || existing[rk] || { partitionKey: pk, rowKey: rk, name: full, number: '', role: '', games: '[]', lastGame: '', photo: '' };
        let gset = []; try { gset = JSON.parse(cur.games || '[]'); } catch { gset = []; }
        if (!gset.includes(s.gameId)) gset.push(s.gameId);
        touched[rk] = {
          ...cur, name: full, number: p.number || cur.number || '', role: p.role || cur.role || '',
          games: JSON.stringify(gset), lastGame: s.date > (cur.lastGame || '') ? s.date : (cur.lastGame || ''),
        };
      }
    }
    // Best-effort photos from the age group's Jopox roster (matched by name). Only the
    // older teams (Edustus/Naiset/U20/U18) have a Jopox subsite → younger teams stay
    // photoless (the UI falls back to a numbered circle).
    const sub = AGE_SUBSITE[String(tk).split(' ')[0]];
    if (sub) {
      if (!photoCache[sub]) { try { photoCache[sub] = await fetchRosterPhotos(sub); } catch { photoCache[sub] = {}; } }
      for (const row of Object.values(touched)) { const ph = photoCache[sub][row.rowKey]; if (ph) row.photo = ph; }
    }
    for (const row of Object.values(touched)) await upsertEntity(T.rosters, row);
  }
  return { teams: Object.keys(perTeam).length };
}

// The accumulated kokoonpano for a team card → sorted list for the card details page.
async function getTeamRoster(seasonId, teamKey) {
  const rows = await listByPartition(T.rosters, `${seasonId}|${teamKey}`);
  const players = rows.map((r) => {
    let games = []; try { games = JSON.parse(r.games || '[]'); } catch { games = []; }
    return { name: r.name, number: r.number || '', role: r.role || '', gamesDressed: games.length, lastGame: r.lastGame || '', photo: r.photo || '' };
  });
  // goalies (MV) last; then most games; then jersey number; then name
  players.sort((a, b) => {
    const ga = a.role === 'MV' ? 1 : 0, gb = b.role === 'MV' ? 1 : 0;
    if (ga !== gb) return ga - gb;
    if (b.gamesDressed !== a.gamesDressed) return b.gamesDressed - a.gamesDressed;
    const na = Number(a.number) || 999, nb = Number(b.number) || 999;
    if (na !== nb) return na - nb;
    return a.name.localeCompare(b.name, 'fi');
  });
  return players;
}

// Safety gate before switching settlement over: compare the runtime engine to the
// precomputed AhmaliigaResults for a round. Returns the mismatches (should be none).
async function validateRoundResults(seasonId, round) {
  const expected = await getResults(seasonId, round);       // precomputed { cardId: pts }
  const { results, games, reportsFetched, eligible } = await computeRoundResults(seasonId, round);
  const ids = new Set([...Object.keys(expected), ...Object.keys(results)]);
  const diffs = [];
  for (const id of ids) {
    const e = expected[id], g = results[id];
    if ((e == null ? 0 : e) !== (g == null ? 0 : g)) diffs.push({ card: id, expected: e ?? 0, got: g ?? 0 });
  }
  return { round, games, eligible, reportsFetched, cards: ids.size, mismatches: diffs.length, diffs: diffs.slice(0, 20) };
}

// The signed-in manager's LIVE progress this (unsettled) round, from the games
// already played — accurate, using box-score rosters + the LOCKED scoring:
//   played/total — how many of my cards have ACTUALLY featured (team card = its
//     team has a played game; player card = the player dressed in one of their
//     team's played games — a player whose team played but who didn't dress is NOT
//     counted).
//   livePoints — my running points so far (captain 2× + prediction bonus once the
//     predicted game is played), i.e. what I'd score if the round ended now.
//   perGame — { gameId: my points from that game } so the timeline can show "+X p".
// Bounded fetches (≤ the played player-eligible games, KV-cached, reused for both
// the roster check and the points).
async function roundProgress(seasonId, round, userId) {
  const squad = await getSquad(userId);
  if (!squad || !squad.cards || !squad.cards.length) return { played: 0, total: 0, livePoints: 0, perGame: {}, perCard: {} };
  const season = await getEntity(T.season, 'season', seasonId);
  const simDate = season && season.simMode ? season.simDate : null;
  const cardsList = await getCards(seasonId);
  const cardMap = {};
  const liveCardPos = {}; // name→tagged position (current)
  const idByName = {};    // posName → card id (bridge Jopox card names ↔ box-score names)
  for (const c of cardsList) {
    cardMap[c.rowKey] = c;
    if (c.kind === 'player' || c.kind === 'goalie') {
      const pk = posName(c.personName || c.name || String(c.rowKey).replace(/^P:/, ''));
      liveCardPos[pk] = c.position || 'field';
      idByName[pk] = c.rowKey;
    }
  }
  const resolveId = (name) => idByName[posName(name)] || ('P:' + name);
  const games = await getRoundGames(seasonId, round);
  const isPlayed = (g) => hasResult(g) && kickedOff(g, simDate);
  const playedGames = games.filter(isPlayed);
  const playedTeamKeys = new Set(playedGames.map(teamKey));

  // Box scores for the played, player-eligible games (bounded, KV-cached) — fetched
  // ONCE and reused for BOTH the roster "did this player dress" check and the points.
  // Skip entirely if the squad holds NO player/goalie card: team-card points come
  // from the game result (not the box score), so an all-team squad needs no reports
  // → the slow per-game Worker fetch is avoided on the common squad-page load.
  const reports = {};
  const extraAges = extraAgesOf(season);
  const squadHasPlayers = squad.cards.some((c) => { const cd = cardMap[c.id]; return cd && cd.kind !== 'team'; });
  const eligible = squadHasPlayers ? playedGames.filter((g) => isPlayerEligible(teamKey(g)) || extraAges.has(String(teamKey(g)).split(' ')[0])) : [];
  await inChunks(eligible, 6, async (g) => { const r = await fetchGameReport(g); if (r) reports[g.gameId] = r; });

  // FROZEN fallback positions — same per-game lock as settlement, so a manager's live
  // points for an already-played game don't shift when a position is re-tagged later.
  const { get: cardPos } = await loadFrozenPositions(seasonId, season, playedGames.map((g) => g.gameId), liveCardPos);

  const ids = squad.cards.map((c) => c.id);
  const captainId = squad.captainId;
  // Rolling lock: an already-played game scores against the squad frozen at ITS
  // kickoff (else the current squad) — so live points match what settlement awards.
  // Captain is round-wide (locked at the first kickoff), not per-game.
  const lineups = await getLineupsMap(seasonId, userId);
  const roundCaptain = roundCaptainOf(lineups, round, captainId);

  // Live points: run the locked scoring per played game (so we get a per-game figure
  // for the timeline), take that game's effective squad, apply the captain 2×, sum.
  // perCard = each card's own round contribution (captain 2×) for the team view.
  const perGame = {};
  const perCard = {};
  let livePoints = 0;
  for (const g of playedGames) {
    const rep = reports[g.gameId];
    const { results } = computeRoundPoints({ games: [g], reports: rep ? { [g.gameId]: rep } : {}, extraAges, cardPos, resolveId });
    const eff = effectiveSquad(g, lineups, ids, captainId);
    let gPts = 0;
    for (const id of eff.ids) {
      const p = results[id]; if (!p) continue;
      const e = id === roundCaptain ? p * 2 : p;
      gPts += e;
      perCard[id] = (perCard[id] || 0) + e;
    }
    gPts = Math.round(gPts * 10) / 10;
    if (gPts) { perGame[g.gameId] = gPts; livePoints += gPts; }
  }
  for (const id of Object.keys(perCard)) perCard[id] = Math.round(perCard[id] * 10) / 10;
  // Per-card "why these points" strings for the games PLAYED so far — same format as
  // the settled summary (roundResults teamReason/playerReason). One extra PURE call over
  // the already-fetched reports (no new box-score fetches). Combined per card across the
  // played games ("Voitto 3–1 · Tappio 0–2"), so the live Tulokset list can mirror the
  // settled breakdown mid-round.
  const { reasons: liveReasons } = computeRoundPoints({ games: playedGames, reports, extraAges, cardPos, resolveId });
  // Prediction bonus counts once its predicted game has been played.
  const pred = await getEntity(T.predictions, `${seasonId}|${round}`, userId);
  if (pred && pred.gameId && playedGames.some((g) => String(g.gameId) === String(pred.gameId))) {
    const pg = playedGames.find((g) => String(g.gameId) === String(pred.gameId));
    const pb = predictionBonus({ gameId: pred.gameId, homeGoals: pred.homeGoals, awayGoals: pred.awayGoals }, pg);
    if (pb) livePoints += pb;
  }
  // Pending transfer penalty for THIS round (extra transfers beyond the free
  // allowance) — subtract it live too, so the dashboard's running points match what
  // settlement + the ranking already apply. Only for the current round's own squad.
  const progressUsed = (Number(squad.roundNo) === round)
    ? (Number(squad.transfersUsedThisRound) || 0)
    : await transfersUsedInRound(seasonId, userId, round); // squad moved on (held round) → audit log
  const transferPenalty = ECON.transferPenalty * Math.max(0, progressUsed - ECON.transfersPerRound);
  if (transferPenalty) livePoints -= transferPenalty;
  livePoints = Math.round(livePoints * 10) / 10;

  // order-independent name match (roster is Last/First; the card name may be either)
  const tokens = (s) => new Set(String(s || '').toLocaleUpperCase('fi').split(/\s+/).filter(Boolean));
  const sameName = (a, b) => { const ta = tokens(a), tb = tokens(b); if (!ta.size || ta.size !== tb.size) return false; for (const x of ta) if (!tb.has(x)) return false; return true; };
  let played = 0;
  for (const sc of squad.cards) {
    const card = cardMap[sc.id] || {};
    if (card.kind === 'team') {
      if (playedTeamKeys.has(String(sc.id).replace(/^T:/, ''))) played++;
      continue;
    }
    const playerName = card.personName || String(sc.id).replace(/^P:/, '');
    const playerTeam = card.sub || card.teamKey || '';
    let didPlay = false;
    for (const g of playedGames.filter((x) => teamKey(x) === playerTeam)) {
      const rep = reports[g.gameId];
      const roster = rep && rep.rosters ? (g.ahmaHome ? rep.rosters.home : rep.rosters.away) : null;
      const list = (roster && roster.players) || [];
      if (list.some((p) => sameName(playerName, `${p.last} ${p.first}`))) { didPlay = true; break; }
    }
    if (didPlay) played++;
  }
  // Per-card breakdown (name + avatar + live points + captain) so the round page can
  // show a LIVE "pisteet korteittain" list mid-round, mirroring the settled summary.
  const cardBreakdown = squad.cards
    .map((sc) => {
      const cd = cardMap[sc.id] || {};
      return { id: sc.id, name: cd.name || String(sc.id).replace(/^[TP]:/, ''), kind: cd.kind || 'team', photo: cd.photo || '', pts: Math.round((perCard[sc.id] || 0) * 10) / 10, reason: liveReasons[sc.id] || '', isCaptain: sc.id === roundCaptain };
    })
    .sort((a, b) => b.pts - a.pts);
  return { played, total: squad.cards.length, livePoints, perGame, perCard, cards: cardBreakdown };
}

// Shape a round's stored games into the client form used by the dashboard event
// list + the round timeline (buildEvents). ONE place so /state and /roundProgress
// never drift.
function shapeGamesForClient(gs) {
  return (gs || []).map((g) => ({
    gameId: g.gameId, home: g.home, away: g.away, ahmaHome: g.ahmaHome, date: g.date, level: g.level,
    // extra fields so the client can open the box score (/gamezone/game/:id)
    homeTeamId: g.homeTeamId, awayTeamId: g.awayTeamId,
    homeLogo: g.homeLogo, awayLogo: g.awayLogo, homeGoals: g.homeGoals, awayGoals: g.awayGoals,
  }));
}

// Extract the age group ("U15") from a game level or team name; '' if none.
function ageOf(s) { const m = String(s || '').match(/U\s*\d+/i); return m ? m[0].replace(/\s+/g, '').toUpperCase() : ''; }

// The card/game GROUP key for matching a card to its games — like `ageOf` but also
// recognises the ageless senior groups (mirrors teamKey in tools/lib/model.js): a
// U-number, else "Naiset" (women), else "Edustus". So Edustus/Naiset player + team
// cards match their games instead of falling through `ageOf`'s '' → no games.
function groupOf(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  const m = t.match(/U\s*\d+/i);
  if (m) return m[0].replace(/\s+/g, '').toUpperCase();
  if (/nais/i.test(t)) return 'Naiset';
  return 'Edustus';
}

// Kortin tiedot — the card + ownership %, per-round history (price + points from
// cardHistory) and the card's games (matched by age group; result only, no
// per-game points). Public read.
async function getCardDetail(seasonId, cardId) {
  const cards = await getCards(seasonId);
  const card = cards.find((c) => c.rowKey === cardId);
  if (!card) return null;
  const managerCount = (await listManagers()).length;
  const ownerCount = card.ownerCount || 0;
  const rounds = await getRounds(seasonId);
  const roundDate = {};
  for (const j of rounds) roundDate[Number(j.rowKey)] = j.endDate || j.startDate || '';
  // Only PLAYED rounds — cardHistory can hold stale rows from an earlier full
  // replay; without this filter the card shows points for not-yet-played rounds.
  const settledRounds = new Set(rounds.filter((j) => j.status === 'settled').map((j) => Number(j.rowKey)));
  // The CURRENT round = first non-settled round (the "current jakso" the app shows,
  // even before its first game) → append its live points as a current-round bar on the
  // card's per-round points, alongside the settled history. 0 until games are played.
  const curRound = liveRoundRow(rounds);
  // Whether the live round has actually moved any price yet (vs sitting at the settled
  // anchor) — decides if the trend arrow shows this jakso's live move or the last settled
  // jakso's direction (see the card return). Right after a settle nothing has moved → show
  // the settled trend, so the market isn't all-flat.
  const liveMoved = !!curRound && cards.some((c) => c.livePrice != null && Number(c.livePrice) !== Number(c.price));
  // A game counts as PLAYED once it has a result and its kickoff has passed — sim seasons
  // by day (simDate), real seasons by the per-game Helsinki clock (simDate null → kickedOff
  // uses helsinkiMs), matching the timeline / live-points predicates.
  const season = await getEntity(T.season, 'season', seasonId);
  const simDate = season && season.simMode ? season.simDate : null;
  const isPlayed = (g) => hasResult(g) && kickedOff(g, simDate);
  // Live points ON DEMAND (fresh, tick-independent); fall back to the tick-persisted
  // value if the box-score compute fails.
  let liveRound = null;
  if (curRound) {
    let pts = Math.round((Number(card.liveRoundPts) || 0) * 10) / 10;
    try { const lp = await liveRoundCardPoints(seasonId, Number(curRound.rowKey)); pts = Math.round((lp.pts[cardId] || 0) * 10) / 10; } catch { /* keep persisted */ }
    liveRound = { round: Number(curRound.rowKey), pts };
  }
  const histRows = await listByPartition(T.cardHistory, `${seasonId}|${cardId}`);
  const history = histRows
    .map((r) => ({ round: Number(r.rowKey), date: roundDate[Number(r.rowKey)] || '', price: Number(r.price) || 0, pts: Number(r.pts) || 0, ownerCount: Number(r.ownerCount) || 0 }))
    .filter((h) => settledRounds.has(h.round))
    .sort((a, b) => a.round - b.round);

  // Match the card's team's games by age group, and by peliryhmä colour when the
  // card has one (so U15 Musta doesn't pull in U15 Valkoinen games). Falls back to
  // age-only when a game carries no colour (can't distinguish).
  const COLORS = /(musta|valkoinen|oranssi|keltainen|sininen|punainen|vihre|harmaa)/i;
  // Group (U-age / Naiset / Edustus). Teams have age/teamKey/name; players carry the
  // team in `sub`. Colour from teamKey/sub only (NOT the player name — a surname could
  // contain a colour word).
  const cardGroup = groupOf(card.age || card.teamKey || (card.kind === 'team' ? card.name : card.sub));
  const cardColor = ((card.teamKey || card.sub || '').match(COLORS) || [])[0];
  const matchGame = (g) => {
    if (groupOf(g.level) !== cardGroup) return false;
    if (!cardColor) return true;
    const ahmaTeam = g.ahmaHome ? g.home : g.away;
    const gColor = ((String(g.level).match(COLORS) || [])[0]) || ((String(ahmaTeam).match(COLORS) || [])[0]);
    return !gColor || gColor.toLowerCase() === cardColor.toLowerCase();
  };
  let games = [];
  if (cardGroup) {
    // PLAYED games only — settled rounds AND the CURRENT round's already-played games
    // (date ≤ sim), so a game the card just played this jakso shows up right away, in
    // sync with the live points. Not-yet-played games are omitted.
    for (const j of rounds) {
      const gs = await getRoundGames(seasonId, Number(j.rowKey));
      for (const g of gs) {
        if (!matchGame(g) || !isPlayed(g)) continue;
        const ahmaGoals = Number(g.ahmaHome ? g.homeGoals : g.awayGoals);
        const oppGoals = Number(g.ahmaHome ? g.awayGoals : g.homeGoals);
        games.push({
          round: Number(j.rowKey), date: g.date || '', opponent: g.ahmaHome ? g.away : g.home, played: true, ahmaGoals, oppGoals,
          // box-score identity — SAME shape as the timeline's ev.game (events.js): team
          // ids (camelCase) resolve the report; logos/goals use tulospalvelu UNDERSCORE
          // names (home_logo/home_goals) which GameHeader reads → logos + score render.
          id: g.gameId, level: g.level || '', homeTeamId: g.homeTeamId || '', awayTeamId: g.awayTeamId || '', ahmaHome: !!g.ahmaHome,
          home: g.home, away: g.away, home_logo: g.homeLogo, away_logo: g.awayLogo, home_goals: g.homeGoals, away_goals: g.awayGoals,
        });
      }
    }
    games.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }

  return {
    card: {
      // U5: `price` = LIVE price (drives the hero price + the "Nyt" history point +
      // buy/sell amount, which the client reads from card.price); `trend` = live trend.
      // The history rows stay SETTLED, so the chart's last real point vs "Nyt" shows
      // the in-round move.
      id: card.rowKey, kind: card.kind, name: card.name, sub: card.sub || '', position: card.position || '', band: card.band,
      price: card.livePrice != null ? card.livePrice : card.price,
      // Settled anchor (round-start price) + this jakso's live move, exposed SEPARATELY so
      // the card can show "Jaksossa: ±X" honestly — `price` above collapses live/settled.
      settledPrice: Number(card.price) || 0, liveTrend: card.liveTrend || '',
      // Show THIS jakso's live move (empty = flat, no arrow) only once the live round has
      // actually moved a price; otherwise the last settled jakso's direction. Fixes both a
      // mid-round non-mover showing a stale ↑/↓ AND a freshly-settled market looking all-flat.
      trend: liveMoved ? (card.liveTrend || '') : (card.trend || ''), photo: card.photo || '',
      lastPts: card.lastPts || 0, seasonPts: card.seasonPts || 0,
    },
    managerCount, ownerCount,
    ownerPct: managerCount ? Math.round((ownerCount / managerCount) * 100) : 0,
    history, liveRound, games,
    // Team cards: the accumulated kokoonpano from game rosters (null until a game is played).
    roster: card.kind === 'team' ? await getTeamRoster(seasonId, card.teamKey || card.name) : undefined,
  };
}

async function getPrediction(seasonId, round, userId) {
  const row = await getEntity(T.predictions, `${seasonId}|${round}`, userId);
  return row ? { gameId: row.gameId, homeGoals: Number(row.homeGoals), awayGoals: Number(row.awayGoals) } : null;
}

async function savePrediction(seasonId, round, userId, gameId, homeGoals, awayGoals) {
  const games = await getRoundGames(seasonId, round);
  const game = games.find((g) => g.gameId === String(gameId));
  if (!game) throw badRequest('Ottelu ei kuulu tähän jaksoon.');
  // Kickoff lock: once the predicted game has started, its result is (or soon
  // will be) known → predicting/editing it is closed. Sim-clock aware, like the
  // squad rolling-lock (a replay's games have historical dates, so a wall-clock
  // check would read them ALL as started and lock every prediction).
  const season = await getEntity(T.season, 'season', seasonId);
  if (gameStarted(game, season)) throw badRequest('Ottelu on jo alkanut — veikkausta ei voi enää muuttaa.');
  const h = Number(homeGoals), a = Number(awayGoals);
  if (!Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0 || h > 30 || a > 30) throw badRequest('Virheellinen tulos.');
  // Predicting is a real action → join as a manager (like saveSquad). Nickname from profile.
  let nickname = '';
  try { const u = await getEntity('Users', userId, 'profile'); nickname = (u && u.nickname) || ''; } catch { /* optional */ }
  await ensureManager(userId, nickname);
  await upsertEntity(T.predictions, {
    partitionKey: `${seasonId}|${round}`, rowKey: userId,
    gameId: String(gameId), homeGoals: h, awayGoals: a, updatedAt: new Date().toISOString(),
  });
  return { gameId: String(gameId), homeGoals: h, awayGoals: a };
}

// Bonus for a score prediction vs the actual result: exact 3 / right winner+margin
// 2 / right winner 1 / wrong 0.
function predictionBonus(pred, game) {
  if (!pred || !game) return 0;
  const ph = Number(pred.homeGoals), pa = Number(pred.awayGoals);
  const ah = Number(game.homeGoals), aa = Number(game.awayGoals);
  if ([ph, pa, ah, aa].some((x) => !Number.isFinite(x))) return 0;
  const sign = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
  if (sign(ph - pa) !== sign(ah - aa)) return 0;
  if (ph === ah && pa === aa) return ECON.predict.exact;
  if (ph - pa === ah - aa) return ECON.predict.margin;
  return ECON.predict.winner;
}

// --- Player photos from the Jopox rosters (matched by team + name) ---

const ROSTER_BASE = 'https://www.kiekko-ahma.fi';
const IMAGEBANK = 'https://static.jopox.fi/kiekko-ahma/imagebank';
const ROSTER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
// Player-eligible teamKey age → Jopox subsiteId (see src/data/jopoxTeams.js).
// Kiekko-Ahma Jopox subsites per age group (kiekko-ahma.fi/joukkueet/<id>) — mirror of
// src/data/jopoxTeams.js. Used for player photos; older + younger teams so a card whose
// player has moved up an age group still resolves (photos are matched across ALL of these).
const AGE_SUBSITE = { Edustus: 9947, Naiset: 9974, U20: 9948, U18: 9949, U15: 9951, U14: 9952, U13: 9953, U11: 9955 };

const normName = (s) => String(s || '').toLocaleLowerCase('fi')
  .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/å/g, 'a')
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// {normalizedName: photoUrl} for a Jopox team roster (both name orders keyed).
async function fetchRosterPhotos(subsiteId) {
  const res = await fetch(`${ROSTER_BASE}/joukkueet/${subsiteId}`, { headers: { 'User-Agent': ROSTER_UA, Accept: 'text/html' } });
  if (!res.ok) throw new Error(`Jopox roster ${subsiteId} -> HTTP ${res.status}`);
  // Deliberately NOT caught: a parse failure must reach enrichPhotos, which would
  // otherwise read it as "this team has no photos" and blank the ones it has.
  const pageProps = jopoxPageProps(await res.text());
  const map = {};
  for (const group of pageProps.players || []) {
    for (const p of group.players || []) {
      if (!p.imagename) continue;
      const photo = `${IMAGEBANK}/${p.imagename}`;
      const first = (p.personFirstname || '').trim(), last = (p.personLastname || '').trim();
      map[normName(`${last} ${first}`)] = photo;
      map[normName(`${first} ${last}`)] = photo;
    }
  }
  return map;
}

// Safe JSON parse with a fallback (baked prior-index / config blobs).
const safeJson = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };

// Jopox roster as a PLAYER LIST (name + goalie flag + photo) — reconcileCards builds the
// LIVE card pool from this. Goalie flag from the position-group title ("Maalivahti");
// teams whose roster isn't position-grouped default to skater (cosmetic — scoring is
// name-based regardless of kind). Name "LAST First" matches box-score scorer card ids.
async function fetchRosterPlayers(subsiteId) {
  const res = await fetch(`${ROSTER_BASE}/joukkueet/${subsiteId}`, { headers: { 'User-Agent': ROSTER_UA, Accept: 'text/html' } });
  if (!res.ok) return [];
  const pageProps = jopoxPageProps(await res.text());
  const out = [];
  for (const group of pageProps.players || []) {
    // Position from the Jopox roster group title (Maalivahdit / Puolustajat / Hyökkääjät).
    // A skater in no specific position group → 'field' (kenttäpelaaja).
    const gtitle = String(group.title || group.name || group.groupName || '');
    const position = /maaliv|goalie/i.test(gtitle) ? 'goalie'
      : /puolust/i.test(gtitle) ? 'defender'
      : /hy[öo]kk|forward/i.test(gtitle) ? 'forward'
      : 'field';
    for (const p of group.players || []) {
      const first = (p.personFirstname || '').trim(), last = (p.personLastname || '').trim();
      if (!first && !last) continue;
      out.push({ name: `${last} ${first}`.trim(), isGoalie: position === 'goalie', position, photo: p.imagename ? `${IMAGEBANK}/${p.imagename}` : '' });
    }
  }
  return out;
}

// LIVE pool reconcile (project_ahmaliiga_live_beta). ADD-ONLY + idempotent: adds any
// missing PLAYER cards (eligible teams' Jopox rosters) + TEAM cards (teamKeys in the
// synced games), priced from the BAKED prior index (U15 → flat u15Flat; no prior → mid).
// NEVER touches/removes existing cards (a shrunk roster just leaves a card that stops
// scoring). SOLE pool builder: empty initial seed fills on run 1, mid-season roster/
// fixture changes on later runs. ZERO tulospalvelu calls (prior pre-baked, rosters =
// Jopox). Best-effort per team. Run hourly (tick) + before settle + on admin sync.
async function reconcileCards(seasonId) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) return { addedPlayers: 0, addedTeams: 0 };
  const meta = await getEntity(T.season, 'seasonMeta', seasonId);
  // ONLY live-pool seasons have a baked seasonMeta → for a replay (game-seeded pool) this
  // is a safe no-op BEFORE any Jopox fetch, so the tick/settle can call it unconditionally.
  if (!meta) return { addedPlayers: 0, addedTeams: 0, skipped: 'no-meta' };
  const priorIndex = safeJson(meta && meta.priorIndex, {});
  const teamPrior = safeJson(meta && meta.teamPrior, {});
  const u15Flat = (season.u15Flat != null && season.u15Flat !== '') ? Number(season.u15Flat) : null;
  const playerAges = safeJson(season.playerAges, []);
  const curRound = Number(season.currentRound) || 0;
  const existing = await getCards(seasonId);
  const have = new Set(existing.map((c) => c.rowKey));
  const add = [];
  const bandP = ECON.playerBand, bandT = ECON.band;

  // Which teams actually appear in the season's synced games (played OR upcoming). Player
  // cards AND team cards are BOTH gated on this: a team with no game in the window gets no
  // cards. E.g. men's Edustus — whose only fixture sits outside the friendly beta's rounds —
  // must not seed player cards, since none of its players can ever score in this window.
  const rounds = await getRounds(seasonId);
  const teamKeys = new Set();
  for (const r of rounds) { for (const g of await getRoundGames(seasonId, Number(r.rowKey))) teamKeys.add(teamKey(g)); }
  const gameAges = new Set([...teamKeys].map((tk) => String(tk).split(' ')[0]));

  // 1. Player cards from the eligible teams' Jopox rosters — ONLY for ages that have a game
  // in the window (so an eligible-but-not-playing team seeds no players). TWO-PHASE: gather
  // the whole current roster first, then price relative to the MAX prior among ROSTERED
  // (non-flat) players — NOT a global prevSeason max, which could belong to a non-rostered
  // player and compress everyone to the floor. So the best rostered player reaches the ceiling.
  const rosterAges = Object.keys(AGE_SUBSITE).filter((a) => (isPlayerEligible(a) || playerAges.includes(a)) && gameAges.has(a));
  const existingById = new Map(existing.map((c) => [c.rowKey, c]));
  const liveUpdates = []; // existing cards whose Jopox pelipaikka / team (sub) changed — DISPLAY/tag only
  const roster = []; // {id, name, isGoalie, photo, age, flat, prior}
  // A player CAN sit in two Jopox rosters — a dual-rostered junior plays up (2026-09: Mäkinen
  // Samu is Edustus/puolustaja AND U20/hyökkääjä, Manninen Oskari is in both goalie groups).
  // First roster wins (AGE_SUBSITE order = senior first). Without this the two rosters wrote
  // conflicting patches for the SAME card: two rows with one rowKey, which a Table transaction
  // rejects outright ("multiple changes with same row key") — so EVERY position/team refresh
  // in the batch was lost, every tick, silently. And the two patches fought each other, so the
  // card's team flip-flopped hourly.
  const seenPlayer = new Set();
  for (const age of rosterAges) {
    let list = [];
    try { list = await fetchRosterPlayers(AGE_SUBSITE[age]); } catch { continue; }
    for (const p of list) {
      const id = 'P:' + p.name;
      if (seenPlayer.has(id)) continue; // already taken by an earlier (more senior) roster
      seenPlayer.add(id);
      if (have.has(id)) {
        // Existing card: never touch price/history/squad — but keep the pelipaikka AND the
        // team (`sub`) LIVE from Jopox, so a tagged position or a team move (e.g. U18→U20)
        // AFTER the seed, even post-launch, propagates to the card. Scoring is NAME-based
        // (roundResults keys on "P:"+name, ignores team) → a move needs no card change for
        // points; this is display/tag only. A player is in exactly ONE Jopox roster, so
        // `age` here is their current team. Full-entity Replace so nothing else is lost.
        const cur = existingById.get(id);
        if (cur) {
          const patch = {};
          // A manual override (posOverride, set via the admin overrideCard action) wins
          // over the Jopox roster — e.g. a goalie miscategorised as a field player.
          const newPos = cur.posOverride || (p.position || 'field');
          if ((cur.position || 'field') !== newPos) patch.position = newPos;
          if ((cur.sub || '') !== age) patch.sub = age;
          if (Object.keys(patch).length) {
            const { etag, timestamp, ...clean } = cur;
            liveUpdates.push({ ...clean, ...patch });
          }
        }
        continue;
      }
      have.add(id);
      roster.push({ id, name: p.name, isGoalie: p.isGoalie, position: p.position || 'field', photo: p.photo, age, flat: (age === 'U15' && u15Flat != null), prior: priorIndex[normName(p.name)] ?? null });
    }
  }
  // Scale to the max prior among ROSTERED (non-flat) players + any already-carded players'
  // priorForm, so a LATER reconcile never rescales the pool below what already exists.
  const existMaxP = Math.max(0, ...existing.filter((c) => c.kind !== 'team').map((c) => Number(c.priorForm) || 0));
  const maxP = Math.max(existMaxP, 0, ...roster.filter((r) => !r.flat && r.prior != null).map((r) => r.prior));
  for (const r of roster) {
    const price = r.flat ? u15Flat : priorPrice(r.prior, maxP, bandP);
    add.push({
      partitionKey: seasonId, rowKey: r.id, kind: r.isGoalie ? 'goalie' : 'player',
      name: r.name, sub: r.age, teamKey: '', personName: r.name, age: '',
      position: r.position || 'field', // goalie|defender|forward|field (from the Jopox roster group)
      band: bandNameOf(price, bandP), price, ownerCount: 0, lastPts: 0, seasonPts: 0,
      photo: r.photo || '', priorForm: r.flat ? null : (r.prior ?? null),
      livePrice: price, liveTrend: '', liveRoundPts: 0, seedPrice: price, seedBand: bandNameOf(price, bandP),
    });
  }

  // 2. Team cards from the teamKeys present in the season's synced games (computed above).
  // Same rostered-max scaling among the appearing ages.
  const newTeams = [...teamKeys].filter((tk) => !have.has('T:' + tk));
  const existMaxT = Math.max(0, ...existing.filter((c) => c.kind === 'team').map((c) => Number(c.priorForm) || 0));
  const maxT = Math.max(existMaxT, 0, ...newTeams.map((tk) => teamPrior[String(tk).split(' ')[0]] ?? 0));
  for (const tk of newTeams) {
    have.add('T:' + tk);
    const age = String(tk).split(' ')[0];
    const prior = teamPrior[age] ?? null;
    const price = priorPrice(prior, maxT, bandT);
    add.push({
      partitionKey: seasonId, rowKey: 'T:' + tk, kind: 'team',
      name: tk, sub: age, teamKey: tk, personName: '', age,
      band: bandNameOf(price, bandT), price, ownerCount: 0, lastPts: 0, seasonPts: 0,
      photo: '', priorForm: prior ?? null,
      livePrice: price, liveTrend: '', liveRoundPts: 0, seedPrice: price, seedBand: bandNameOf(price, bandT),
    });
  }

  if (add.length) {
    await upsertBatch(T.cards, add);
    // one history point at the CURRENT round so a new card has price/points history.
    await inChunks(add, 25, (c) => upsertEntity(T.cardHistory, {
      partitionKey: `${seasonId}|${c.rowKey}`, rowKey: String(curRound),
      price: c.price, band: c.band, pts: 0, ownerCount: 0, ownerPct: 0,
    }));
  }
  // Display-only refresh of existing cards (pelipaikka + team) — no history point, economy untouched.
  if (liveUpdates.length) await upsertBatch(T.cards, liveUpdates);
  return {
    addedPlayers: add.filter((c) => c.kind !== 'team').length,
    addedTeams: add.filter((c) => c.kind === 'team').length,
    liveUpdates: liveUpdates.length,
  };
}

// Enrich player/goalie cards with a photo from the Jopox rosters. Matches each player
// against a COMBINED name→photo map built from ALL Ahma age-group pages (preferring the
// card's own declared age), so a player who moved up an age group — e.g. a carded "U15"
// who now plays U18 — still resolves (their photo lives on their CURRENT team's page).
async function enrichPhotos(seasonId) {
  const cards = await getCards(seasonId);
  const players = cards.filter((c) => c.kind !== 'team' && c.personName);
  // Fetch every subsite once; keep per-subsite maps (for the declared-age preference) and
  // a combined union (fallback for moved-up players).
  const subs = [...new Set(Object.values(AGE_SUBSITE))];
  const maps = {};
  const failed = [];
  await inChunks(subs, 4, async (s) => {
    try { maps[s] = await fetchRosterPhotos(s); } catch (e) { maps[s] = {}; failed.push(`${s}: ${(e && e.message) || e}`); }
  });
  const combined = {};
  for (const s of subs) Object.assign(combined, maps[s]);

  // Refuse to write when the SOURCE came back empty. On 2026-10-29 Jopox moved the
  // club site to Nuxt, every roster fetch silently yielded {}, and this ran anyway —
  // blanking the photo on all 84 cards. An empty source means "we cannot see Jopox",
  // never "nobody has a photo", and the two must not look the same to this function.
  if (!Object.keys(combined).length) {
    throw new Error(`Jopox-rostereista ei saatu yhtään kuvaa (${subs.length} joukkuetta)${failed.length ? ' — ' + failed.join('; ') : ''}`);
  }

  let matched = 0;
  const updates = [];
  for (const c of players) {
    const norm = normName(c.personName);
    const declared = AGE_SUBSITE[String(c.sub || c.teamKey || '').split(' ')[0]];
    const photo = (declared && maps[declared] && maps[declared][norm]) || combined[norm] || '';
    if (photo) matched++;
    updates.push({
      // Spread the existing card FIRST: this is a Replace-upsert, so every field
      // missing from the list below would be WIPED — which is how `position` /
      // `posOverride` were lost on 2026-10-29. Same guard as settleRound's.
      ...c,
      partitionKey: seasonId, rowKey: c.rowKey, kind: c.kind, name: c.name, sub: c.sub || '',
      teamKey: c.teamKey || '', personName: c.personName || '', age: c.age || '',
      band: c.band, price: c.price, ownerCount: c.ownerCount || 0, lastPts: c.lastPts || 0,
      seasonPts: c.seasonPts || 0, trend: c.trend || '', priorForm: c.priorForm ?? null,
      seedPrice: c.seedPrice ?? c.price, seedBand: c.seedBand || c.band,
      // No match keeps whatever the card already had. A player missing from the
      // roster this minute (moved up, page half-rendered) must not lose his face.
      photo: photo || c.photo || '',
    });
  }
  await upsertBatch(T.cards, updates);
  return { players: players.length, matched, subsites: subs.length, failed };
}

// A manager's per-round score row (total, rank, per-card breakdown, lineup).
async function getRoundScore(seasonId, round, userId) {
  const row = await getEntity(T.scores, `${seasonId}|${round}`, userId);
  if (!row) return null;
  let breakdown = {}, ids = [], captainId = null;
  try { breakdown = JSON.parse(row.breakdown || '{}'); } catch { breakdown = {}; }
  try { const p = JSON.parse(row.cards || '{}'); ids = p.ids || []; captainId = p.captainId || null; } catch { ids = []; }
  return { total: Number(row.total) || 0, rank: Number(row.rank) || 0, breakdown, ids, captainId };
}

async function clearPartition(table, pk) {
  const rows = await listByPartition(table, pk);
  await inChunks(rows, 25, (r) => deleteEntity(table, r.partitionKey, r.rowKey));
  return rows.length;
}

// A manager's notifications (inbox). RK = reverse-round|order → ascending list is
// already newest-round-first. Returns the items + the unread count for the badge.
async function getNotifications(userId) {
  const rows = await listByPartition(T.messages, userId);
  const items = rows
    .map((r) => ({
      id: r.rowKey, kind: r.kind, title: r.title, body: r.body,
      points: r.points != null ? Number(r.points) : null,
      round: r.round != null ? Number(r.round) : null,
      url: r.url || '',
      createdAt: r.createdAt || '', read: !!r.read,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, unread: items.filter((i) => !i.read).length };
}

// Mark every unread notification for a manager as read (called when they open the
// inbox). Only rewrites the unread ones.
async function markNotificationsRead(userId) {
  const rows = await listByPartition(T.messages, userId);
  const unread = rows.filter((r) => !r.read);
  await inChunks(unread, 25, (r) => upsertEntity(T.messages, { ...r, read: true }));
  return { marked: unread.length };
}

// Remove one notification (the manager clicked it → it's handled and disappears).
async function deleteNotification(userId, id) {
  await deleteEntity(T.messages, userId, String(id));
  return { deleted: String(id) };
}

// Remove ALL of a manager's notifications ("Tyhjennä kaikki").
async function clearNotifications(userId) {
  const rows = await listByPartition(T.messages, userId);
  await inChunks(rows, 25, (r) => deleteEntity(T.messages, r.partitionKey, r.rowKey));
  return { cleared: rows.length };
}

// --- M8: prize vouchers (F10) — top-3 rewards, redeemed at the rink via QR ---

// prizeId encodes what the prize is for → deterministic, so re-running
// generateVouchers never duplicates a (scope|round|rank).
const prizeIdOf = (scope, round, rank) => `${scope}|${round}|${rank}`;

const shapeVoucher = (r) => ({
  prizeId: r.rowKey, scope: r.scope, round: r.round != null ? Number(r.round) : null,
  rank: Number(r.rank) || 0, prize: r.prize || '', status: r.status || 'issued',
  issuedAt: r.issuedAt || '', redeemedAt: r.redeemedAt || '', redeemedByName: r.redeemedByName || '',
});
// Issued (claimable) first, then by rank.
const voucherSort = (a, b) => (a.status === b.status ? a.rank - b.rank : a.status === 'issued' ? -1 : 1);

// Award top-`top` prize vouchers for a settled round (scope 'round') or the whole
// season (scope 'season', round = -1) from the leaderboard. Idempotent per
// (scope|round|rank); notifies each fresh winner. Bots are skipped.
// Default 1: both the round and the season reward the WINNER only (user 2026-09-27). It was
// 3, which silently contradicted the automatic round award (top: 1) and the game's own copy.
async function generateVouchers(seasonId, { scope, round, prizes, top = 1 } = {}) {
  const sc = scope === 'season' ? 'season' : 'round';
  const rnd = sc === 'season' ? -1 : Number(round);
  // Never award a round that is still waiting for late results: issuing a voucher cannot be
  // taken back (it is keyed by user+prize, so a later re-settle would issue a SECOND one to
  // the real winner) — so the standings must be final first.
  if (sc === 'round') {
    const jrow = (await getRounds(seasonId)).find((j) => Number(j.rowKey) === rnd);
    if (jrow && jrow.status === 'pending') {
      throw badRequest(`Jakso ${rnd + 1} odottaa puuttuvia tuloksia — palkintoa ei voi vielä jakaa.`);
    }
  }
  const rows = await getLeaderboard(seasonId, sc, rnd);
  const winners = rows.filter((r) => r.rank >= 1 && r.rank <= top).sort((a, b) => a.rank - b.rank);
  const managers = await listManagers();
  const humanIds = new Set(managers.filter((m) => !m.isBot).map((m) => m.userId));
  const nowIso = new Date().toISOString();
  const defaultPrize = (rank) => `${sc === 'season' ? 'Koko kausi' : `Jakso ${rnd + 1}`} — sija ${rank}`;
  const created = [];
  for (const w of winners) {
    if (!humanIds.has(w.userId)) continue; // bots don't collect prizes
    const prizeId = prizeIdOf(sc, rnd, w.rank);
    const prize = (prizes && prizes[w.rank]) || defaultPrize(w.rank);
    const ok = await insertEntity(T.vouchers, {
      partitionKey: w.userId, rowKey: prizeId,
      scope: sc, round: rnd, rank: w.rank, prize, nickname: w.nickname || '',
      status: 'issued', issuedAt: nowIso, redeemedAt: '', redeemedBy: '', redeemedByName: '',
    });
    if (!ok) continue; // already awarded → idempotent skip
    created.push({ userId: w.userId, nickname: w.nickname, rank: w.rank, prize });
    // '!'-prefixed rowKey sorts before the round-summary messages → shows on top.
    await upsertEntity(T.messages, {
      partitionKey: w.userId, rowKey: `!reward|${prizeId}`,
      kind: 'reward', title: 'Voitit palkinnon! 🏆',
      body: `${prize}. Näytä QR-koodi Kiekko-Ahman kioskissa lunastaaksesi.`,
      points: null, round: sc === 'season' ? null : rnd, url: '/ahmaliiga/rewards', createdAt: nowIso, read: false,
    });
    try { await sendPush(w.userId, { title: 'Voitit palkinnon! 🏆', body: `${prize}. Lunasta kioskissa.`, url: '/ahmaliiga/rewards', tag: `ahmaliiga-prize-${prizeId}` }); } catch (e) { /* best-effort */ }
  }
  return { scope: sc, round: rnd, top, created: created.length, winners: created };
}

// A manager's own vouchers (claimable + already redeemed).
async function getMyVouchers(userId) {
  const rows = await listByPartition(T.vouchers, userId);
  return rows.map(shapeVoucher).sort(voucherSort);
}

// Kiosk view: resolve a scanned QR code → that manager's identity + vouchers.
async function getVouchersForKiosk(qrCode) {
  const m = await getManagerByCode(qrCode);
  if (!m) return null;
  const userId = m.partitionKey; // raw row → userId is the partition key
  const vouchers = await getMyVouchers(userId);
  return { userId, nickname: m.nickname || '', vouchers };
}

// Redeem ONE voucher, atomically. The ETag guard makes a double-scan safe: the
// second writer loses the race (412) → treated as already redeemed.
async function redeemVoucher(managerId, prizeId, redeemedBy, redeemedByName) {
  const row = await getEntity(T.vouchers, managerId, String(prizeId || ''));
  if (!row) throw badRequest('Palkintoa ei löytynyt.');
  if (row.status === 'redeemed') throw badRequest('Palkinto on jo lunastettu.');
  const ok = await updateEntityIfMatch(T.vouchers, {
    ...row, status: 'redeemed', redeemedAt: new Date().toISOString(),
    redeemedBy: redeemedBy || '', redeemedByName: redeemedByName || '',
  }, row.etag);
  if (!ok) throw badRequest('Palkinto on jo lunastettu.');
  return { ok: true, prizeId: row.rowKey, prize: row.prize };
}

// Reset the replay: pointer → round 0, rounds → open, cards restored to seed
// prices, all Scores/SeasonScores cleared. Card ownership/lastPts zeroed.
// By default KEEPS squads, bots, managers and results (so you can just settle
// again). With `{ hard: true }` it ALSO wipes every squad (→ empty teams + full
// budget + transfers reset), every round's predictions, and the bot managers —
// a clean slate for the whole participant state (human registrations are kept).
async function resetSim(seasonId, opts = {}) {
  const seasonRow = await getEntity(T.season, 'season', seasonId);
  if (!seasonRow) throw badRequest('Kausi puuttuu.');
  const rounds = await getRounds(seasonId);
  // Rewind the pointer + sim clock (back to the first round's start), auto off.
  await upsertEntity(T.season, { ...seasonRow, currentRound: 0,
    simDate: (rounds[0] && rounds[0].startDate) || '', autoStep: false });
  for (const j of rounds) if (j.status && j.status !== 'open') await upsertEntity(T.rounds, { ...j, status: 'open' });
  const cards = await getCards(seasonId);
  await upsertBatch(T.cards, cards.map((c) => {
    const price = c.seedPrice != null ? Number(c.seedPrice) : Number(c.price);
    const band = c.seedBand || c.band;
    return {
      partitionKey: seasonId, rowKey: c.rowKey, kind: c.kind, name: c.name, sub: c.sub || '',
      teamKey: c.teamKey || '', personName: c.personName || '', age: c.age || '',
      band, price, ownerCount: 0, lastPts: 0, seasonPts: 0, priorForm: c.priorForm ?? null,
      seedPrice: price, seedBand: band, photo: c.photo || '',
    };
  }));
  for (let j = 0; j < rounds.length; j++) await clearPartition(T.scores, `${seasonId}|${j}`);
  await clearPartition(T.seasonScores, seasonId);
  // Predictions + notifications are per-round pick/settlement state → always clear
  // on a reset so an old test's veikkaukset don't linger and re-settle themselves.
  let predictions = 0;
  for (const j of rounds) predictions += await clearPartition(T.predictions, `${seasonId}|${j.rowKey}`);
  const oldMsgs = await listEntities(T.messages);
  await inChunks(oldMsgs, 25, (r) => deleteEntity(T.messages, r.partitionKey, r.rowKey));
  // Prize vouchers are awarded from a settled round's leaderboard → stale on a reset;
  // clear them too (else old prizes linger + auto-regenerate on the next settle).
  const oldVouchers = await listEntities(T.vouchers);
  await inChunks(oldVouchers, 25, (r) => deleteEntity(T.vouchers, r.partitionKey, r.rowKey));
  // Per-game frozen lineup snapshots (PK = seasonId|userId) — MUST clear on a reset,
  // else a re-settle reads a stale snapshot (old captain/cards from a buggy period) and
  // the recompute keeps the wrong values. Deleting them lets settlement re-freeze from
  // the current squads + current ECON (correct captain ×2 + v2 prediction bonus).
  const oldLineups = (await listEntities(T.lineups)).filter((r) => String(r.partitionKey).startsWith(`${seasonId}|`));
  await inChunks(oldLineups, 25, (r) => deleteEntity(T.lineups, r.partitionKey, r.rowKey));

  let wiped = { predictions, vouchers: oldVouchers.length, lineups: oldLineups.length };
  if (opts.hard) {
    // Every squad (human + bot) → gone, so teams empty + budget full + transfers reset.
    const squads = await listEntities(T.squads, "RowKey eq 'current'");
    await inChunks(squads, 25, (r) => deleteEntity(T.squads, r.partitionKey, r.rowKey));
    // ALL managers (bots + humans) → gone. A hard reset = a fully fresh season: nobody is
    // "joined" until they build a squad again (saveSquad re-registers them via
    // ensureManager). This keeps the participant count truly at 0 at season start rather
    // than carrying over stale registrations from the previous test. (Users/accounts are
    // untouched — only the Ahmaliiga manager rows go.)
    const managers = await listEntities(T.managers, "RowKey eq 'profile'");
    const bots = managers.filter((m) => m.isBot).length;
    await inChunks(managers, 25, (r) => deleteEntity(T.managers, r.partitionKey, r.rowKey));
    wiped = { ...wiped, squads: squads.length, managers: managers.length, bots };
  } else {
    // Squads are KEPT — but rewind each to round 0 as its OWN new round-start: reset
    // roundNo + the transfer counter, and re-anchor roundStart to the current cards.
    // Without this a stale transfersUsedThisRound (from before the reset) would charge a
    // phantom transfer penalty on the re-settled round 0 (the bug behind Lasse's -5).
    const squads = await listEntities(T.squads, "RowKey eq 'current'");
    for (const s of squads) {
      let cards = []; try { cards = JSON.parse(s.cards || '[]'); } catch { cards = []; }
      await upsertEntity(T.squads, { ...s, roundNo: 0, transfersUsedThisRound: 0, roundStart: JSON.stringify(cards.map((c) => c.id)) });
    }
    wiped = { ...wiped, squadsReset: squads.length };
  }
  return { reset: true, rounds: rounds.length, wiped };
}

// ===== Sim clock — advance a REPLAY one day at a time (a compressed stand-in for
// wall-clock; a GitHub Actions cron bumps it hourly). When the sim date passes a
// round's end, that round settles automatically. This is the M5 groundwork: for a
// real season, swap simDate → the real date and the same job settles rounds as
// they actually end. =====

// Turn the automatic stepping (cron) on/off for a season. Enabling it also seeds
// the sim clock (at the current, first-unsettled round) if it isn't set yet, so the
// dashboard countdown works right away.
async function setAutoStep(seasonId, on) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) throw badRequest('Kausi puuttuu.');
  const patch = { ...season, autoStep: !!on };
  if (on && !/^\d{4}-\d{2}-\d{2}$/.test(season.simDate || '')) {
    const rounds = await getRounds(seasonId);
    const firstUnsettled = rounds.find((j) => j.status !== 'settled') || rounds[0];
    if (firstUnsettled) patch.simDate = firstUnsettled.startDate;
  }
  await upsertEntity(T.season, patch);
  return { autoStep: !!on, simDate: patch.simDate || season.simDate || '' };
}

// Interpret a start-time string as FINNISH wall-clock (Europe/Helsinki, DST-correct via
// Intl) UNLESS it already carries an explicit zone (trailing Z or ±hh:mm). Azure runs in
// UTC, so `new Date("2026-08-12T12:00")` would parse as 12:00 UTC = 15:00 Finnish — the
// go-live bug where the gate opened 3 h late. Returns a Date (UTC instant).
function parseFinnishStart(s) {
  const str = String(s).trim();
  if (/z$|[+-]\d{2}:?\d{2}$/i.test(str)) return new Date(str); // explicit zone → trust it
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return new Date(str); // unknown shape → best effort
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +(m[6] || 0);
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Helsinki', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const base = Date.UTC(y, mo - 1, d, h, mi, se);
  let ts = base;
  for (let i = 0; i < 2; i++) { // converge around DST transitions
    const p = Object.fromEntries(dtf.formatToParts(new Date(ts)).map((x) => [x.type, +x.value]));
    if (p.hour === 24) p.hour = 0; // some ICU builds render midnight as 24
    const zoned = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    ts = base - (zoned - ts);
  }
  return new Date(ts);
}

// Set (or clear, pass null) the season's public START time — a real ISO timestamp shown
// to players before the game opens. While now < startAt the dashboard shows a "not
// started yet" info card (squad-building is open, but keep autoStep OFF so nothing locks
// until you flip it at launch). Clearing startAt (null) removes the pre-start state.
// Input is FINNISH local time (e.g. "2026-08-12T12:00") unless it carries a zone.
async function setStart(seasonId, startAt) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) throw badRequest('Kausi puuttuu.');
  const val = startAt == null || startAt === '' ? '' : parseFinnishStart(startAt).toISOString();
  await upsertEntity(T.season, { ...season, startAt: val });
  return { startAt: val || null };
}

// B8 reminders (in-app; push added in P2 at the SAME emit points). Runs every tick from
// stepSim. Idempotent: each message has a fixed rowKey + an existence check → emitted once,
// never re-marked unread. `!`-prefixed rowKeys sort to the top of the inbox (actionable).
//   • roundOpen  — a new jakso is current → "päivitä pakka + veikkaa" (round 0 = kausi alkoi)
//   • lockSoon   — first game within REMIND_DAYS AND (squad<5 OR no prediction)
//   • seasonEnd  — all rounds settled → "kausi päättyi"
const REMIND_DAYS = 2; // sim-days before the first game to warn about the lock
async function emitRoundReminders(seasonId) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) return { emitted: 0 };
  const rounds = await getRounds(seasonId);
  if (!rounds.length) return { emitted: 0 };
  const managers = (await listManagers()).filter((m) => !m.isBot);
  const nowIso = new Date().toISOString();
  let emitted = 0;
  // emitOnce: emit the in-app message + optional push AT MOST ONCE per reminder, keyed
  // to a DURABLE marker (notifyLog) — NOT the in-app message. The user can clear/delete
  // in-app notifications; keying idempotency off the message meant clearing it caused a
  // re-emit + RE-PUSH on the next tick (a push every hour). The marker lives in a table
  // the notification UI never touches, so a cleared reminder never comes back.
  const emitOnce = async (uid, rowKey, msg, pushPayload) => {
    if (await getEntity(T.notifyLog, uid, rowKey)) return; // already handled — never re-emit/re-push
    // Backfill on deploy: if the in-app message still exists (pre-marker era, user hasn't
    // cleared it), treat as already-notified — set the marker and skip (NO re-push).
    if (await getEntity(T.messages, uid, rowKey)) {
      await upsertEntity(T.notifyLog, { partitionKey: uid, rowKey, createdAt: nowIso });
      return;
    }
    await upsertEntity(T.notifyLog, { partitionKey: uid, rowKey, createdAt: nowIso }); // mark first → never re-attempt even if the push below throws
    await upsertEntity(T.messages, { partitionKey: uid, rowKey, kind: 'remind', points: null, round: null, createdAt: nowIso, read: false, ...msg });
    emitted++;
    if (pushPayload) { try { await sendPush(uid, pushPayload); } catch (e) { /* best-effort */ } }
  };

  if (rounds.every((j) => j.status === 'settled')) {
    for (const m of managers) await emitOnce(m.userId, '!season|end',
      { title: 'Kausi päättyi', body: 'Katso lopullinen sijoituksesi koko kaudelta.', url: '/ahmaliiga/ranking?tab=season' },
      { title: 'Kausi päättyi', body: 'Katso lopullinen sijoituksesi koko kaudelta.', url: '/ahmaliiga/ranking?tab=season', tag: 'ahmaliiga-season-end' });
    return { emitted };
  }

  const curNo = activeRoundNo(season, rounds);
  const cur = rounds.find((j) => Number(j.rowKey) === curNo);
  if (!cur || cur.status === 'settled') return { emitted };
  const clock = (season.simMode && season.simDate) ? season.simDate : new Date().toISOString().slice(0, 10);
  const games = await getRoundGames(seasonId, curNo);
  const gameDays = games.map((g) => String(g.date || '').slice(0, 10)).filter(Boolean).sort();
  const firstGame = gameDays[0] || null;
  const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  // Fire 1–2 sim-days before the first game (date-granular; the sim visits every date so
  // no window is ever skipped). If the round's first game is on its opening Monday (0-day
  // buffer) this is skipped — that's fine: the turnover push ("Jakso N+1 alkoi") already
  // notified, and the rolling lock means the carried-over squad plays that game anyway.
  const lockSoon = firstGame && firstGame > clock && firstGame <= addDays(clock, REMIND_DAYS);

  for (const m of managers) {
    const uid = m.userId;
    // Round-open nudge. Only round 0 (kausi alkoi) also PUSHes — for later rounds the
    // settlement turnover push already notified, so a 2nd push would be spam (in-app only).
    await emitOnce(uid, `!remind|${curNo}|open`,
      curNo === 0
        ? { title: 'Ahmaliiga alkoi! 🏒', body: 'Pelit ovat käynnissä — kokoa pakkasi ja veikkaa.', url: '/ahmaliiga/squad' }
        : { title: `Jakso ${curNo + 1} alkoi`, body: 'Päivitä pakkasi ja veikkaa ennen jakson ensimmäistä peliä.', url: '/ahmaliiga/squad' },
      curNo === 0 ? { title: 'Ahmaliiga alkoi! 🏒', body: 'Pelit ovat käynnissä — kokoa pakkasi ja veikkaa.', url: '/ahmaliiga/squad', tag: 'ahmaliiga-start' } : null);
    if (lockSoon && !(await getEntity(T.notifyLog, uid, `!remind|${curNo}|lock`))) {
      const squad = await getSquad(uid);
      const incomplete = !squad || !squad.cards || squad.cards.length < 5;
      const pred = await getPrediction(seasonId, curNo, uid);
      if (incomplete || !pred) {
        // NOT "pakka lukittuu" — only the captain hard-locks; cards score per game (rolling).
        await emitOnce(uid, `!remind|${curNo}|lock`,
          { title: 'Jakson pelit alkavat pian', body: 'Valitse kapteeni ja viimeistele pakka + veikkaus ennen ensimmäistä peliä.', url: '/ahmaliiga/squad' },
          { title: 'Jakson pelit alkavat pian', body: 'Valitse kapteeni ja viimeistele pakka + veikkaus ennen ensimmäistä peliä.', url: '/ahmaliiga/squad', tag: `ahmaliiga-lock-${curNo}` });
      }
    }
  }
  return { emitted, curNo, lockSoon };
}

// Advance the sim clock by `days` and settle any round whose window has now fully
// passed (ascending). Idempotent-friendly: settlement itself is idempotent and the
// clock only moves forward. Auto-stepping switches off once the last round settles.
async function stepSim(seasonId, days = 1) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) throw badRequest('Kausi puuttuu.');
  const rounds = await getRounds(seasonId);
  if (!rounds.length) return { simDate: season.simDate || '', settled: [] };

  // Initialise the clock at the first NOT-YET-settled round's start if unset/invalid
  // (so it picks up correctly even if some rounds were settled manually).
  const firstUnsettled = rounds.find((j) => j.status !== 'settled') || rounds[rounds.length - 1];
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(season.simDate || '');
  let sim;
  if (season.realClock) {
    // REAL clock (F2.5): each tick syncs the game clock to TODAY's real date (monotonic
    // — never rewinds), so a round settles when its window actually ends. The cron only
    // sets how often we check; settlement granularity stays a day. Use the HELSINKI date
    // (the league runs on Finnish calendar days) — the UTC date would flip 2–3 h late.
    const today = helsinkiToday();
    const cur = valid ? season.simDate : firstUnsettled.startDate;
    sim = today > cur ? today : cur;
  } else {
    // SIM / replay: advance the compressed clock by `days` (the running test season).
    let s = valid ? season.simDate : firstUnsettled.startDate;
    const d = new Date(s + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + Math.max(1, Number(days) || 1));
    sim = d.toISOString().slice(0, 10);
  }

  // Settle each not-yet-settled round whose end has passed; stop at the first that
  // hasn't ended (rounds are ordered).
  // REAL clock: a round's endDate is its LAST day (games on it belong to the round), and
  // under the real clock those games aren't played until that evening — so settle only
  // once the day is fully PAST (endDate < today), i.e. on the following day. The sim/replay
  // clock jumps whole days with all results already stored, so its endDate-day settle
  // (endDate <= sim) stays correct and is left unchanged (frozen backtest invariant).
  const ended = season.realClock ? (j) => j.endDate && j.endDate < sim : (j) => j.endDate && j.endDate <= sim;
  const settled = [];
  const held = [];
  for (const j of rounds) {
    if (j.status === 'settled') continue;
    if (!ended(j)) break;
    // A round waiting for late results holds the queue: rounds settle in order (card prices
    // step from the previous round's), so the next one must not be scored ahead of it.
    const r = await settleRound(seasonId, Number(j.rowKey));
    if (r && r.pending) { held.push(r); break; }
    settled.push(Number(j.rowKey));
  }

  // settleRound rewrote currentRound; re-read, store the new date, and stop auto
  // once everything is settled.
  const after = await getEntity(T.season, 'season', seasonId);
  const roundsAfter = await getRounds(seasonId);
  const allSettled = roundsAfter.every((j) => j.status === 'settled');
  await upsertEntity(T.season, { ...after, simDate: sim, autoStep: allSettled ? false : after.autoStep });
  // U5: live reband the IN-PROGRESS round (started, not settled) so card prices move
  // mid-round with the games played so far. Best-effort — never breaks the tick.
  try {
    const cur = liveRoundRow(roundsAfter);
    if (cur && (!cur.startDate || cur.startDate <= sim)) await liveReband(seasonId, Number(cur.rowKey));
  } catch (e) { /* best-effort */ }
  // B8: emit round/lock/season reminders (best-effort — never breaks the tick).
  try { await emitRoundReminders(seasonId); } catch (e) { /* best-effort */ }
  return { simDate: sim, settled, held, done: allSettled, mode: season.realClock ? 'real' : 'sim' };
}

// F2.5: opt a season into the REAL clock (tick syncs to today's date instead of
// advancing a compressed replay). DORMANT by default — the running test season has
// no realClock flag, so it keeps its sim behaviour untouched. Flip this only for a
// season you want to track the real calendar.
async function setRealClock(seasonId, on) {
  const season = await getEntity(T.season, 'season', seasonId);
  if (!season) throw badRequest('Kausi puuttuu.');
  await upsertEntity(T.season, { ...season, realClock: !!on });
  return { realClock: !!on };
}

// Recompute every squad's money-in-hand bank from its holdings (budget minus the
// sum of lock-in buy prices, clamped ≥ 0). Repairs banks left inconsistent by the
// earlier current-price debit bug — no full reset needed, squads are untouched.
async function recomputeBanks(seasonId) {
  const season = await getEntity(T.season, 'season', seasonId);
  const budget = season && season.budget != null ? Number(season.budget) : ECON.budget;
  const rows = await listEntities(T.squads, "RowKey eq 'current'");
  let fixed = 0;
  for (const row of rows) {
    let cards = [];
    try { cards = JSON.parse(row.cards || '[]'); } catch { cards = []; }
    const spent = cards.reduce((s, c) => s + (Number(c.buyPrice) || 0), 0);
    const bank = Math.max(0, Math.round((budget - spent) * 10) / 10);
    if (Number(row.bank) !== bank) { await upsertEntity(T.squads, { ...row, bank }); fixed++; }
  }
  return { squads: rows.length, fixed };
}

// Status for the admin panel.
async function getSimStatus(seasonId) {
  const season = await getEntity(T.season, 'season', seasonId);
  const rounds = await getRounds(seasonId);
  const managers = await listManagers();
  const settled = rounds.filter((j) => j.status === 'settled').length;
  const pendRow = pendingRoundRow(rounds);
  const resultsLoaded = (await listByPartition(T.results, `${seasonId}|0`)).length > 0;
  const gamesLoaded = (await getRoundGames(seasonId, 0)).length > 0;
  // Managers who have actually built a squad (≥1 card) — the real participant count vs.
  // bare registrations (join / stale test managers with no cards).
  const squads = await listEntities(T.squads, "RowKey eq 'current'");
  const squadsBuilt = squads.filter((q) => { try { return JSON.parse(q.cards || '[]').length > 0; } catch { return false; } }).length;
  const cards = await getCards(seasonId);
  return {
    season: seasonId,
    currentRound: season ? Number(season.currentRound != null ? season.currentRound : 0) : 0,
    roundCount: rounds.length,
    settled,
    humans: managers.filter((m) => !m.isBot).length,
    bots: managers.filter((m) => m.isBot).length,
    squadsBuilt,
    resultsLoaded,
    gamesLoaded,
    schedule: scheduleView(season, rounds),
    simDate: (season && season.simDate) || '',
    autoStep: !!(season && season.autoStep),
    realClock: !!(season && season.realClock),
    // A jakso held for late results (settleHold) — the panel shows it so the operator knows
    // why the round count stopped moving.
    pending: pendRow ? { round: Number(pendRow.rowKey), missing: Number(pendRow.settleMissing) || 0,
      deadline: pendRow.settleDeadline || null } : null,
    // live-beta fields
    startAt: (season && season.startAt) || '',
    livePool: !!(season && season.livePool),
    players: cards.filter((c) => c.kind !== 'team').length,
    teams: cards.filter((c) => c.kind === 'team').length,
  };
}

// Admin correction: remove a wrongly-charged transfer penalty from a manager's settled
// round (zero the penalty, add it back to the round total, drop the _transfers row), then
// re-rank that round + recompute the cumulative season table. Sticks across a re-settle
// (the idempotency path reuses the frozen penalty, now 0). Used for the disputed -5 whose
// evidence is gone (pre-audit-log); safe + reusable for future cases.
async function refundPenalty(seasonId, userId, round) {
  const row = await getEntity(T.scores, `${seasonId}|${round}`, userId);
  if (!row) throw badRequest('Ei pistesriviä tälle managerille/jaksolle.');
  const penalty = Number(row.penalty) || 0;
  if (penalty <= 0) return { changed: false, penalty: 0, message: 'Ei sakkoa tässä jaksossa.' };
  let breakdown = {}; try { breakdown = JSON.parse(row.breakdown || '{}'); } catch { breakdown = {}; }
  delete breakdown._transfers;
  const newTotal = Math.round(((Number(row.total) || 0) + penalty) * 10) / 10;
  await upsertEntity(T.scores, { ...row, total: newTotal, penalty: 0, breakdown: JSON.stringify(breakdown) });
  // Re-rank that round by total.
  const roundRows = await listByPartition(T.scores, `${seasonId}|${round}`);
  roundRows.sort((a, b) => (Number(b.total) || 0) - (Number(a.total) || 0));
  for (let i = 0; i < roundRows.length; i++) await upsertEntity(T.scores, { ...roundRows[i], rank: i + 1 });
  // Recompute the cumulative season table (ranks + totals) over all rounds.
  const rounds = await getRounds(seasonId);
  await recomputeSeasonScores(seasonId, rounds.length - 1);
  return { changed: true, userId, round, refunded: penalty, oldTotal: Number(row.total) || 0, newTotal };
}

// Remove trailing EMPTY rounds (0 games) left over from a re-seed with a different
// cadence — e.g. a weekly seed (34 rounds) then a 2-week re-seed (17) left phantom
// jaksot 18–34 with no games. Deletes every round numbered ABOVE the last round that
// has games, plus its (0-point) score rows, and clamps the round pointer. Safe: the
// removed rounds have no games → no points lost.
async function pruneRounds(seasonId) {
  const rounds = await getRounds(seasonId);
  const keys = new Set(rounds.map(r => gamesKey(seasonId, r)));
  const allGames = (await listEntities(T.games)).filter(g => keys.has(g.partitionKey));
  const gameRounds = new Set();
  for (const g of allGames) { const p = String(g.partitionKey).split('|'); if (p[0] === seasonId) gameRounds.add(Number(p[1])); }
  const maxGameRound = gameRounds.size ? Math.max(...gameRounds) : -1;
  const stale = rounds.filter((r) => Number(r.rowKey) > maxGameRound);
  if (maxGameRound < 0 || stale.some(r => r.status !== 'open')) throw badRequest('Vain tulevia tyhjiä jaksoja voi poistaa.');
  for (const r of stale) {
    await deleteEntity(T.rounds, r.partitionKey, r.rowKey);
    await clearPartition(T.scores, `${seasonId}|${r.rowKey}`);   // 0-point score rows
    await clearPartition(T.results, `${seasonId}|${r.rowKey}`);  // per-card results (empty)
    await clearPartition(T.games, gamesKey(seasonId,r));    // games (none in a pruned round)
  }
  const season = await getEntity(T.season, 'season', seasonId);
  if (season && Number(season.currentRound) > maxGameRound) {
    await upsertEntity(T.season, { ...season, currentRound: Math.max(0, maxGameRound) });
  }
  if (maxGameRound >= 0) await recomputeSeasonScores(seasonId, maxGameRound);
  return { removed: stale.length, keptThrough: maxGameRound, keptJakso: maxGameRound + 1 };
}

module.exports = {
  ECON, T, badRequest, shapeGamesForClient,
  getActiveSeason, getCards, getRounds, currentRoundNo, activeRoundNo, seedSeason, assertGameOpen,
  buildRoundWindows, ensureRoundsCover,
  getManager, joinManager, getSquad, saveSquad,
  loadResults, getResults, getResultsFull, settleRound, resetPrices, resetTransfers, seedBots, resetSim, recomputeBanks, stepSim, setAutoStep, setStart, setRealClock, getSimStatus, enrichPhotos,
  gameStarted, hasResult, cardTeamKeyOf, lockGamesByTeam, isCardTradeLocked,
  liveRoundRow, pendingRoundRow, settleHold,
  getLeaderboard, getLiveLeaderboard, liveReband, liveRoundCardPoints, getStanding, getRoundScore, listManagers, refundPenalty, pruneRounds,
  loadGames, getRoundGames, getPrediction, savePrediction, predictionBonus, getCardDetail, getRoundList,
  captureRosters, getTeamRoster, emitRoundReminders,
  getNotifications, markNotificationsRead, deleteNotification, clearNotifications,
  syncSeasonGames, reconcileCards, overrideCardPosition, deleteCard, freezeGamePositions, computeRoundResults, validateRoundResults, roundProgress,
  ensureQrCode, generateVouchers, getMyVouchers, getVouchersForKiosk, redeemVoucher,
};
