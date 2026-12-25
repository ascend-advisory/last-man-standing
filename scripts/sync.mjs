// Pulls fixtures and 90-minute results from LiveScore's public scores feed into Supabase.
// Run by GitHub Actions (.github/workflows/sync.yml). Needs Node 20+, no packages, no API key.
//
// The feed is the one behind livescore.com: one request per day returns every game that day.
// It is not an official, documented API, so if LiveScore change it this script will report
// an error and results can be entered by hand in the app until it is fixed.

const FEED = 'https://prod-public-api.livescore.com/v1/api/app/date/soccer';

// LiveScore competition name -> our division (null = cup: only games involving our 92 clubs)
const COMPETITIONS = {
  'Premier League': 'Premier League',
  'Championship': 'Championship',
  'League 1': 'League One',
  'League 2': 'League Two',
  'FA Cup': null
};

// Short names that don't start the same way as the full club name.
const ALIASES = {
  'wolves': 'wolverhampton wanderers', 'qpr': 'queens park rangers', 'west brom': 'west bromwich albion',
  'mk dons': 'milton keynes dons', 'sheffield utd': 'sheffield united', 'sheffield wed': 'sheffield wednesday',
  'man city': 'manchester city', 'man united': 'manchester united', 'man utd': 'manchester united',
  'spurs': 'tottenham hotspur', 'brighton': 'brighton and hove albion', 'nottm forest': 'nottingham forest',
  'notts co': 'notts county'
};

// LiveScore status -> the codes the database uses
const STATUS = { 'FT': 'FT', 'AET': 'AET', 'AP': 'PEN', 'Postp.': 'PST', 'Canc.': 'CANC', 'Aband.': 'ABD', 'NS': 'NS' };
const POSTPONED = ['PST', 'CANC', 'ABD'];

export function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(a?fc)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

// Match a feed team to one of ours: saved id, exact name, alias, then a unique prefix in the same division.
export function matchTeam(feedTeam, teams, division) {
  const byId = teams.find(t => t.api_team_id === feedTeam.id);
  if (byId) return byId;
  const n = norm(feedTeam.name);
  const target = ALIASES[n] || n;
  const exact = teams.filter(t => norm(t.name) === target);
  if (exact.length === 1) return exact[0];
  if (!division) return null;
  const pool = teams.filter(t => t.division === division && t.api_team_id == null);
  const pre = pool.filter(t => { const o = norm(t.name); return o.startsWith(target) || target.startsWith(o); });
  return pre.length === 1 ? pre[0] : null;
}

const num = v => (v === undefined || v === null || v === '' ? null : Number(v));
const dates = (from, to) => {
  const out = []; const d = new Date(from + 'T12:00:00Z'); const end = new Date(to + 'T12:00:00Z');
  while (d <= end) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
};
const kickoff = esd => {
  const s = String(esd || '');
  return s.length >= 12 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00Z` : null;
};

// Read one day from the feed and return the games we care about.
export async function readDay(day, fetchFn) {
  const url = `${FEED}/${day.replace(/-/g, '')}/0?MD=1`;
  let r;
  try { r = await fetchFn(url, { headers: { 'User-Agent': 'Mozilla/5.0 (last-man-standing results sync)', Accept: 'application/json' } }); }
  catch (e) { throw new Error(`Could not reach LiveScore for ${day}: ${e.message}`); }
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`LiveScore returned something other than data for ${day} (HTTP ${r.status}). The feed may have changed: enter results by hand until it is fixed.`); }
  if (!r.ok || !Array.isArray(data.Stages)) throw new Error(`LiveScore feed looks different from expected for ${day} (HTTP ${r.status}). Enter results by hand until it is fixed.`);
  const games = [];
  for (const st of data.Stages) {
    if (st.Ccd !== 'england' && st.Cnm !== 'England') continue;
    const comp = st.CompN || st.Snm;
    if (!(comp in COMPETITIONS)) continue;
    for (const e of st.Events || []) {
      if (!e.T1 || !e.T2 || !e.T1[0] || !e.T2[0]) continue;
      const status = STATUS[e.Eps] || e.Eps;
      const finished = ['FT', 'AET', 'PEN'].includes(status);
      games.push({
        id: Number(e.Eid), competition: comp === 'FA Cup' ? (st.Snm || 'FA Cup') : COMPETITIONS[comp],
        division: COMPETITIONS[comp], kickoff: kickoff(e.Esd), status,
        home: { id: Number(e.T1[0].ID), name: e.T1[0].Nm }, away: { id: Number(e.T2[0].ID), name: e.T2[0].Nm },
        // Ordinary-time (90-minute) score. Extra time and penalties never count.
        home_90: finished ? num(e.Tr1OR ?? e.Tr1) : null,
        away_90: finished ? num(e.Tr2OR ?? e.Tr2) : null
      });
    }
  }
  return games;
}

// League tables: each division's page on the same feed carries the season's games and a table.
const STAGE = 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/england';
const LEAGUES = { 'Premier League': 'premier-league', 'Championship': 'championship', 'League One': 'league-1', 'League Two': 'league-2' };

// From one division's page: feed team id -> { pos, form }. Form is the last five league
// results, oldest first (e.g. 'WWDLW'), worked out from the games. Position comes from the
// feed's own table (which includes any points deductions), or is worked out from the games
// if the table isn't there or doesn't line up.
export function buildTable(data) {
  const games = [];
  for (const st of (data && data.Stages) || []) for (const e of st.Events || []) {
    if (e.Eps !== 'FT' || !e.T1 || !e.T2 || !e.T1[0] || !e.T2[0]) continue;
    const h = num(e.Tr1), a = num(e.Tr2);
    if (h === null || a === null) continue;
    games.push({ at: String(e.Esd || ''), h: Number(e.T1[0].ID), a: Number(e.T2[0].ID), hs: h, as: a });
  }
  games.sort((x, y) => x.at.localeCompare(y.at));
  const rec = new Map();
  const get = id => { if (!rec.has(id)) rec.set(id, { id, pts: 0, gd: 0, gf: 0, res: [] }); return rec.get(id); };
  for (const g of games) {
    const H = get(g.h), A = get(g.a);
    const r = g.hs > g.as ? ['W', 'L'] : g.hs < g.as ? ['L', 'W'] : ['D', 'D'];
    H.res.push(r[0]); A.res.push(r[1]);
    H.pts += r[0] === 'W' ? 3 : r[0] === 'D' ? 1 : 0; A.pts += r[1] === 'W' ? 3 : r[1] === 'D' ? 1 : 0;
    H.gd += g.hs - g.as; A.gd += g.as - g.hs; H.gf += g.hs; A.gf += g.as;
  }
  const worked = [...rec.values()].sort((x, y) => y.pts - x.pts || y.gd - x.gd || y.gf - x.gf);
  const pos = new Map(worked.map((t, i) => [t.id, i + 1]));
  try {
    const tables = (data.LeagueTable && data.LeagueTable.L && data.LeagueTable.L[0] && data.LeagueTable.L[0].Tables) || [];
    const overall = tables.find(t => Number(t.LTT) === 1) || tables[0];
    const rows = (overall && overall.team) || [];
    const feedPos = new Map(rows.map(r => [Number(r.Tid), Number(r.rnk)]).filter(([id, n]) => id && n));
    const overlap = [...feedPos.keys()].filter(id => rec.has(id)).length;
    if (feedPos.size >= 10 && overlap >= Math.min(rec.size, feedPos.size) * 0.8) { pos.clear(); feedPos.forEach((n, id) => pos.set(id, n)); }
  } catch { /* fall back to the worked-out table */ }
  const out = new Map();
  for (const id of new Set([...pos.keys(), ...rec.keys()]))
    out.set(id, { pos: pos.get(id) ?? null, form: rec.has(id) ? rec.get(id).res.slice(-5).join('') || null : null });
  return out;
}

// All four divisions in one map. A division that fails is skipped and logged; it never stops the sync.
export async function readTables(fetchFn, log = () => {}) {
  const all = new Map();
  for (const [div, slug] of Object.entries(LEAGUES)) {
    try {
      const r = await fetchFn(`${STAGE}/${slug}/0?MD=1`, { headers: { 'User-Agent': 'Mozilla/5.0 (last-man-standing results sync)', Accept: 'application/json' } });
      const t = buildTable(JSON.parse(await r.text()));
      if (!t.size) throw new Error('no table');
      t.forEach((v, k) => all.set(k, v));
    } catch (e) { log(`League table for ${div} not available (${e.message}). Positions and form left as they were.`); }
  }
  return all;
}

// A game is checked for a result from this many minutes after kick-off
// (90 minutes plus half-time and stoppage time), every 15 minutes until it has one.
const FINISH_AFTER_MIN = 110;
const LOOKBACK_HOURS = 12;

// Which schedule entry started this run (GitHub passes the cron line). The 15-minute
// entry only checks for results; everything else is a full sync of the round.
const RESULTS_SCHEDULE = /^\*\/15 /;

export async function run({ env = process.env, fetchFn = fetch, today = new Date().toISOString().slice(0, 10), now = null, log = console.log } = {}) {
  const resultsOnly = RESULTS_SCHEDULE.test(env.SCHEDULE || '');
  const SUPABASE_SERVICE_KEY = (env.SUPABASE_SERVICE_KEY || '').trim();
  if (!env.SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY.');
  const SUPABASE_URL = env.SUPABASE_URL.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(SUPABASE_URL)) {
    throw new Error('SUPABASE_URL should be the Project URL, like https://abcdefgh.supabase.co.');
  }
  if (!/^(sb_secret_|eyJ)/.test(SUPABASE_SERVICE_KEY)) {
    throw new Error('SUPABASE_SERVICE_KEY should start with sb_secret_ (or eyJ for an old service_role key). Check the secret in GitHub.');
  }
  const sbHead = { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) sbHead.Authorization = 'Bearer ' + SUPABASE_SERVICE_KEY;
  const sb = async (method, path, body, extra = {}) => {
    const r = await fetchFn(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { ...sbHead, ...extra }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (!r.ok) throw new Error(`Supabase ${method} ${path} failed (${r.status}): ${text.slice(0, 300)}`);
    try { return text ? JSON.parse(text) : null; }
    catch { throw new Error(`Supabase ${method} ${path} returned a web page, not data. Check SUPABASE_URL.`); }
  };

  if (env.TEST_FROM) return testRun({ from: env.TEST_FROM, to: env.TEST_TO || env.TEST_FROM, fetchFn, log, sb });

  const nowMs = now ? new Date(now).getTime() : Date.now();
  const teams = await sb('GET', 'teams?select=id,name,division,api_team_id');
  const unmatched = new Set();
  let tables = null; // read once per run, only on a full sync

  // Load one round's fixtures (all its days, or only some) and work out pick results.
  const syncRound = async (round, onlyDays) => {
    const rows = [];
    for (const day of dates(round.window_start, round.window_end).filter(d => !onlyDays || onlyDays.has(d))) {
      for (const g of await readDay(day, fetchFn)) {
        const home = matchTeam(g.home, teams, g.division);
        const away = matchTeam(g.away, teams, g.division);
        for (const [ft, ours] of [[g.home, home], [g.away, away]]) {
          if (ours && ours.api_team_id == null) {
            ours.api_team_id = ft.id;
            await sb('PATCH', `teams?id=eq.${ours.id}`, { api_team_id: ft.id });
          }
          if (!ours && g.division) unmatched.add(`${ft.name} (${g.competition}, id ${ft.id})`);
        }
        if (!home && !away) continue; // cup tie between two clubs outside the four divisions
        rows.push({ _feed: [g.home.id, g.away.id],
          id: g.id, round_id: round.id, competition: g.competition, kickoff: g.kickoff,
          home_team_id: home ? home.id : null, away_team_id: away ? away.id : null,
          home_name: home ? home.name : g.home.name, away_name: away ? away.name : g.away.name,
          status: g.status, home_90: g.home_90, away_90: g.away_90, updated_at: new Date().toISOString()
        });
      }
    }
    // Positions and form going into the game: refreshed on full syncs until kick-off, then frozen.
    if (!onlyDays && rows.some(r => Date.parse(r.kickoff) > nowMs)) {
      if (!tables) tables = await readTables(fetchFn, log);
      if (tables.size) for (const r of rows) {
        if (!(Date.parse(r.kickoff) > nowMs)) continue;
        const [h, a] = r._feed.map(id => tables.get(id) || {});
        Object.assign(r, { home_pos: h.pos ?? null, away_pos: a.pos ?? null, home_form: h.form ?? null, away_form: a.form ?? null });
      }
    }
    const withSnap = rows.filter(r => 'home_pos' in r), plain = rows.filter(r => !('home_pos' in r));
    const save = batch => sb('POST', 'fixtures?on_conflict=id', batch, { Prefer: 'resolution=merge-duplicates,return=minimal' });
    for (const batch of [withSnap, plain]) {
      batch.forEach(r => delete r._feed);
      if (!batch.length) continue;
      try { await save(batch); }
      catch (e) {
        // Database not yet updated for positions and form: save the fixtures without them.
        if (batch !== withSnap || !/home_pos|home_form|away_pos|away_form|column/i.test(e.message)) throw e;
        log('Positions and form not saved (database needs migration 008). Fixtures saved without them.');
        await save(batch.map(({ home_pos, away_pos, home_form, away_form, ...r }) => r));
      }
    }

    // A game moved outside the weekend no longer appears in it: treat it as postponed.
    // Only on a full sync, which reads every day of the round.
    if (!onlyDays) {
      const have = await sb('GET', `fixtures?round_id=eq.${round.id}&select=id,status`);
      const seen = new Set(rows.map(r => r.id));
      const gone = have.filter(f => !seen.has(Number(f.id)) && !POSTPONED.includes(f.status)).map(f => f.id);
      if (gone.length) await sb('PATCH', `fixtures?id=in.(${gone.join(',')})`, { status: 'PST' });
    }
    const changed = await sb('POST', 'rpc/sync_apply_results', { p_round_id: round.id });
    log(`Round ${round.number}: ${rows.length} fixtures synced, ${changed} pick results updated.`);
    return rows.length;
  };

  const finish = async extra => {
    const rounds = await maintainRounds({ sb, fetchFn, log, nowMs, syncRound });
    if (unmatched.size) log(`Could not match these teams (set teams.api_team_id in Supabase if one is ours):\n  ${[...unmatched].join('\n  ')}`);
    return { ...extra, ...rounds, unmatched: [...unmatched] };
  };

  const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  let rounds = (await sb('GET', 'rounds?confirmed=eq.false&select=id,number,window_start,window_end&order=number'))
    .filter(r => r.window_start <= addDays(today, 10) && r.window_end >= addDays(today, -4));
  if (!rounds.length) { log('No rounds in play this week.'); return finish({ rounds: 0 }); }

  // Results check (the 15-minute schedule): only fetch when a game should have finished
  // and doesn't have a final result yet. Otherwise stop without calling LiveScore.
  let onlyDays = null;
  if (resultsOnly) {
    const iso = ms => new Date(ms).toISOString();
    const due = await sb('GET', `fixtures?select=id,kickoff,round_id,status` +
      `&and=(kickoff.lte.${iso(nowMs - FINISH_AFTER_MIN * 60000)},kickoff.gte.${iso(nowMs - LOOKBACK_HOURS * 3600000)})` +
      `&status=not.in.(FT,AET,PEN,PST,CANC,ABD)`);
    if (!due.length) { log('No games due to have finished without a result. Nothing to fetch.'); return finish({ due: 0 }); }
    onlyDays = new Set(due.map(f => String(f.kickoff).slice(0, 10)));
    const roundIds = new Set(due.map(f => f.round_id));
    rounds = rounds.filter(r => roundIds.has(r.id));
    log(`${due.length} game(s) due to have finished. Checking ${[...onlyDays].join(', ')}.`);
  }

  let total = 0;
  for (const round of rounds) total += await syncRound(round, onlyDays);
  return finish({ rounds: rounds.length, fixtures: total });
}

// ---------------------------------------------------------------------------
// Rounds run themselves: confirm finished rounds, then set up the next weekend.
// ---------------------------------------------------------------------------

const DEADLINE_LOCAL = '18:00';        // 6pm Friday, UK time (rule 5)
const DEADLINE_BEFORE_KO_MIN = 60;     // or this long before the first game, if that's earlier
const MIN_NOTICE_HOURS = 24;           // never create a round that closes sooner than this
const SEARCH_WEEKENDS = 8;

// UK local date + time -> UTC ISO string (handles GMT and BST).
export function ukToUtc(date, hhmm) {
  const [y, m, d] = date.split('-').map(Number), [hh, mm] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const p = {}; for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess))) p[x.type] = x.value;
  const shownAsUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess - (shownAsUtc - guess)).toISOString();
}

const ddmm = d => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

// Plan the next round: the first Friday-to-Monday weekend after `from` that has Premier League,
// Championship or FA Cup games (so international weekends are skipped) and gives enough notice.
export async function planNextRound({ from, fetchFn, nowMs, log = () => {} }) {
  const d = new Date(from + 'T12:00:00Z');
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  for (let w = 0; w < SEARCH_WEEKENDS; w++, d.setUTCDate(d.getUTCDate() + 7)) {
    const fri = d.toISOString().slice(0, 10);
    const days = dates(fri, new Date(d.getTime() + 3 * 86400000).toISOString().slice(0, 10));
    const games = [];
    for (const day of days) games.push(...await readDay(day, fetchFn));
    const top = games.filter(g => ['Premier League', 'Championship'].includes(g.division) || g.division === null).length;
    if (!games.length) { log(`Weekend of ${ddmm(fri)}: no games found.`); continue; }
    if (!top) { log(`Weekend of ${ddmm(fri)}: international weekend (only League One and Two playing), skipped.`); continue; }
    let deadline = ukToUtc(fri, DEADLINE_LOCAL);
    const firstKo = games.map(g => g.kickoff).filter(Boolean).sort()[0];
    if (firstKo) {
      const beforeKo = new Date(new Date(firstKo).getTime() - DEADLINE_BEFORE_KO_MIN * 60000).toISOString();
      if (beforeKo < deadline) deadline = beforeKo;
    }
    if (new Date(deadline).getTime() < nowMs + MIN_NOTICE_HOURS * 3600000) {
      log(`Weekend of ${ddmm(fri)}: too close to its deadline to open now, skipped.`); continue;
    }
    return { window_start: fri, window_end: days[days.length - 1], deadline,
      label: `${ddmm(fri)} to ${ddmm(days[days.length - 1])}`, games: games.length };
  }
  return null;
}

async function maintainRounds({ sb, fetchFn, log, nowMs, syncRound }) {
  const confirmed = (await sb('POST', 'rpc/sync_auto_confirm', {})) || [];
  for (const c of confirmed) {
    log(`Round ${c.round} confirmed automatically: ${c.knocked_out} knocked out` +
      (c.outcome === 'won' ? '. We have a winner.' : c.outcome === 'rolled_over' ? '. Everyone left went out, so the pot rolls over.' : '.'));
  }
  const st = await sb('POST', 'rpc/sync_round_state', {});
  if (!st || st.status !== 'active' || st.open_rounds > 0) return { confirmed: confirmed.length };

  const today = new Date(nowMs).toISOString().slice(0, 10);
  const after = st.last_window_end && st.last_window_end >= today
    ? new Date(new Date(st.last_window_end + 'T12:00:00Z').getTime() + 86400000).toISOString().slice(0, 10)
    : today;
  const plan = await planNextRound({ from: after, fetchFn, nowMs, log });
  if (!plan) { log('No playable weekend found in the next 8 weeks, so no new round was created.'); return { confirmed: confirmed.length }; }
  const number = await sb('POST', 'rpc/sync_create_round', {
    p_label: plan.label, p_window_start: plan.window_start, p_window_end: plan.window_end, p_deadline: plan.deadline });
  if (number == null) return { confirmed: confirmed.length };
  const ukDeadline = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: '2-digit', month: '2-digit',
    year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(plan.deadline));
  log(`Round ${number} created: games ${plan.label}, picks close ${ukDeadline} (UK time).`);
  const [created] = await sb('GET', `rounds?select=id,number,window_start,window_end&competition_id=eq.${st.competition_id}&number=eq.${number}`);
  if (created) await syncRound(created, null);
  return { confirmed: confirmed.length, created: number };
}

// Test mode: show what the feed returns for a past weekend. Reads teams only, saves nothing.
async function testRun({ from, to, fetchFn, log, sb }) {
  log(`TEST RUN for ${from} to ${to}. Nothing is saved.\n`);
  const teams = (await sb('GET', 'teams?select=id,name,division,api_team_id')).map(t => ({ ...t, api_team_id: null }));
  const unmatched = new Set(); const seenClubs = new Set(); let n = 0;
  const verdict = (us, them) => us > them ? 'WON' : 'OUT';
  for (const day of dates(from, to)) {
    const games = await readDay(day, fetchFn);
    log(`${day}: ${games.length} games`);
    for (const g of games) {
      const h = matchTeam(g.home, teams, g.division), a = matchTeam(g.away, teams, g.division);
      for (const [ft, ours] of [[g.home, h], [g.away, a]]) {
        if (ours) { ours.api_team_id = ft.id; seenClubs.add(ours.id); } else if (g.division) unmatched.add(`${ft.name} (${g.competition})`);
      }
      if (!h && !a) continue;
      const hn = h ? h.name : g.home.name + ' [not ours]', an = a ? a.name : g.away.name + ' [not ours]';
      let line = `  [${g.competition}] ${hn} ${g.home_90 != null ? g.home_90 + '-' + g.away_90 : 'v'} ${an} (${g.status}${['AET', 'PEN'].includes(g.status) ? ', 90 min score shown' : ''})`;
      if (POSTPONED.includes(g.status)) line += '  -> both picks: POSTPONED, through';
      else if (g.home_90 != null) line += `  -> ${h ? h.name : 'home'}: ${verdict(g.home_90, g.away_90)}, ${a ? a.name : 'away'}: ${verdict(g.away_90, g.home_90)}`;
      log(line); n++;
    }
  }
  log(`\n${n} games read. ${seenClubs.size} of our 92 clubs played.`);
  const tables = await readTables(fetchFn, log);
  const byFeed = new Map(teams.filter(t => t.api_team_id != null).map(t => [t.api_team_id, t]));
  const shown = [...tables.entries()].filter(([id]) => byFeed.has(id));
  log(`League tables: ${tables.size} clubs read, ${shown.length} matched to ours.`);
  for (const [id, v] of shown.sort((x, y) => byFeed.get(x[0]).division.localeCompare(byFeed.get(y[0]).division) || (x[1].pos ?? 99) - (y[1].pos ?? 99)).slice(0, 8))
    log(`  ${byFeed.get(id).name} (${byFeed.get(id).division}): position ${v.pos ?? '?'}, last five ${v.form || '?'}`);
  log(unmatched.size ? `Teams not matched to our 92 clubs:\n  ${[...unmatched].join('\n  ')}` : 'Every club in the four divisions matched.');
  return { test: true, games: n, clubs: seenClubs.size, unmatched: [...unmatched] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().catch(e => { console.error(e.message); process.exit(1); });
}
