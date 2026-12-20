const { app } = require('@azure/functions');
const { ensureTables } = require('../lib/tables');
const { getActiveSeason, stepSim, syncSeasonGames, reconcileCards, freezeGamePositions } = require('../lib/ahmaliiga');

// POST /api/runAhmaliigaTick — advance the Ahmaliiga sim clock one day and settle
// any round whose window has passed. Fired by a GitHub Actions cron (hourly), so
// it is key-gated by the `x-ahmaliiga-key` header matching the AHMALIIGA_CRON_KEY
// app-setting (same pattern as the backup cron). Only steps when the active
// season has autoStep on — the operator flips it from the admin panel.
app.http('runAhmaliigaTick', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'runAhmaliigaTick',
  handler: async (request, context) => {
    try {
      const key = process.env.AHMALIIGA_CRON_KEY;
      if (!key || request.headers.get('x-ahmaliiga-key') !== key) {
        return { status: 403, jsonBody: { error: 'Ei käyttöoikeutta.' } };
      }
      await ensureTables();
      const season = await getActiveSeason();
      if (!season) return { jsonBody: { ok: true, skipped: 'no-season' } };

      // LIVE pool: keep the fixture list + roster pool fresh EVERY tick, regardless of
      // autoStep. A failed real-season sync must stop this tick before
      // scoring. A later successful sync reconciles any interrupted moves.
      let live = null;
      if (season.livePool) {
        const sync = await syncSeasonGames(season.rowKey).catch((e) => ({ error: String(e && e.message || e) }));
        if (season.realClock && sync.error) {
          context.log('Ahmaliiga fixture sync failed: ' + sync.error);
          return { status: 503, jsonBody: { ok: false, skipped: 'sync-failed', simDate: season.simDate || '' } };
        }
        const rec = await reconcileCards(season.rowKey).catch((e) => ({ error: String(e && e.message || e) }));
        // Lock each played game's defender-bonus position so a later re-tag can't rewrite
        // an already-played game's points (manager-visible points stay stable).
        const froze = await freezeGamePositions(season.rowKey, season).catch((e) => ({ error: String(e && e.message || e) }));
        live = { sync, rec, froze };
      }
      if (!season.autoStep) return { jsonBody: { ok: true, skipped: 'auto-off', live, simDate: season.simDate || '' } };

      const result = await stepSim(season.rowKey, Number(request.query.get('days')) || 1);
      return { jsonBody: { ok: true, live, ...result } };
    } catch (err) {
      context.log('runAhmaliigaTick failed: ' + (err && err.stack || err));
      return { status: 500, jsonBody: { error: String(err && err.message || err) } };
    }
  },
});
