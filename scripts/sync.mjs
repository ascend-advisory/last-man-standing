// Pulls fixtures and 90-minute results from API-Football into Supabase.
// Run by GitHub Actions (.github/workflows/sync.yml). Needs Node 20+, no packages.

const LEAGUES = [
  { id: 39, name: 'Premier League', division: 'Premier League' },
  { id: 40, name: 'Championship', division: 'Championship' },
  { id: 41, name: 'League One', division: 'League One' },
  { id: 42, name: 'League Two', division: 'League Two' },
  { id: 45, name: 'FA Cup', division: null }
];
const API = 'https://v3.football.api-sports.io';

// API short names that don't start the same way as the full club name.
const ALIASES = {
  'wolves': 'wolverhampton wanderers', 'qpr': 'queens park rangers', 'west brom': 'west bromwich albion',
  'mk dons': 'milton keynes dons', 'sheffield utd': 'sheffield united', 'sheffield wed': 'sheffield wednesday',
  'man city': 'manchester city', 'man united': 'manchester united', 'man utd': 'manchester united',
  'spurs': 'tottenham hotspur', 'brighton': 'brighton and hove albion', 'nottm forest': 'nottingham forest',
  'notts co': 'notts county', 'leyton orient': 'leyton orient'
};

export function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(a?fc)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

// Match an API team to one of ours: saved id, exact name, alias, then a unique prefix in the same division.
export function matchTeam(apiTeam, teams, division) {
  const byId = teams.find(t => t.api_team_id === apiTeam.id);
  if (byId) return byId;
  const n = norm(apiTeam.name);
  const target = ALIASES[n] || n;
  const exact = teams.filter(t => norm(t.name) === target);
  if (exact.length === 1) return exact[0];
  if (!division) return null;
  const pool = teams.filter(t => t.division === division && t.api_team_id == null);
  const pre = pool.filter(t => { const o = norm(t.name); return o.startsWith(target) || target.startsWith(o); });
  return pre.length === 1 ? pre[0] : null;
}

export function seasonFor(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return m >= 7 ? y : y - 1;
}

const POSTPONED = ['PST', 'CANC', 'ABD'];

async function apiJson(r, what) {
  const text = await r.text();
  try { return JSON.parse(text); }
  catch { throw new Error(`API-Football returned a web page, not data, for ${what} (HTTP ${r.status}). Check API_FOOTBALL_KEY is the key from dashboard.api-football.com.`); }
}

export async function run({ env = process.env, fetchFn = fetch, today = new Date().toISOString().slice(0, 10), log = console.log } = {}) {
  const SUPABASE_SERVICE_KEY = (env.SUPABASE_SERVICE_KEY || '').trim();
  const API_FOOTBALL_KEY = (env.API_FOOTBALL_KEY || '').trim();
  if (!env.SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY secret.');
  // Accept the project URL with or without a trailing slash or /rest/v1.
  const SUPABASE_URL = env.SUPABASE_URL.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(SUPABASE_URL)) {
    throw new Error('SUPABASE_URL should be the Project URL, like https://abcdefgh.supabase.co ' +
      '(not the dashboard address). Check the secret in GitHub.');
  }
  if (!/^(sb_secret_|eyJ)/.test(SUPABASE_SERVICE_KEY)) {
    throw new Error('SUPABASE_SERVICE_KEY should start with sb_secret_ (or eyJ for an old service_role key). ' +
      'It looks like a different key was pasted. Check the secret in GitHub.');
  }
  if (!API_FOOTBALL_KEY) { log('No API_FOOTBALL_KEY set, so nothing to sync. Results are entered by hand in the app.'); return { skipped: true }; }

  const sbHead = { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) sbHead.Authorization = 'Bearer ' + SUPABASE_SERVICE_KEY;
  const sb = async (method, path, body, extra = {}) => {
    const r = await fetchFn(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { ...sbHead, ...extra }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (!r.ok) throw new Error(`Supabase ${method} ${path} failed (${r.status}): ${text.slice(0, 300)}`);
    try { return text ? JSON.parse(text) : null; }
    catch { throw new Error(`Supabase ${method} ${path} returned a web page, not data. Check SUPABASE_URL is the Project URL.`); }
  };

  const season = Number(env.SEASON) || (env.TEST_FROM ? seasonFor(env.TEST_FROM) : seasonFor(today));
  if (env.TEST_FROM) return testRun({ env, fetchFn, season, log, sb });
  const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

  const rounds = (await sb('GET', 'rounds?confirmed=eq.false&select=id,number,window_start,window_end&order=number'))
    .filter(r => r.window_start <= addDays(today, 10) && r.window_end >= addDays(today, -4));
  if (!rounds.length) { log('No rounds in play this week. Nothing to do.'); return { rounds: 0 }; }

  const teams = await sb('GET', 'teams?select=id,name,division,api_team_id');
  const unmatched = new Set();
  let remaining = null, total = 0;

  for (const round of rounds) {
    const rows = []; let allOk = true;
    for (const lg of LEAGUES) {
      const url = `${API}/fixtures?league=${lg.id}&season=${season}&from=${round.window_start}&to=${round.window_end}&timezone=Europe/London`;
      const r = await fetchFn(url, { headers: { 'x-apisports-key': API_FOOTBALL_KEY } });
      remaining = r.headers.get('x-ratelimit-requests-remaining') ?? remaining;
      const data = await apiJson(r, lg.name);
      const errs = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
      if (!r.ok || (errs && errs.length)) {
        const msg = (errs && errs.join(' ')) || `HTTP ${r.status}`;
        if (/plan|season/i.test(msg)) {
          throw new Error(`API-Football refused season ${season} on your plan: "${msg}". ` +
            'The free plan does not cover this season, so either upgrade the API-Football plan or ' +
            'disable this workflow and enter results by hand in the app (README, "If the feed does not work").');
        }
        log(`Warning: ${lg.name} fetch failed: ${msg}`); allOk = false; continue;
      }
      for (const fx of data.response || []) {
        const home = matchTeam(fx.teams.home, teams, lg.division);
        const away = matchTeam(fx.teams.away, teams, lg.division);
        for (const [api, ours] of [[fx.teams.home, home], [fx.teams.away, away]]) {
          if (ours && ours.api_team_id == null) {
            ours.api_team_id = api.id;
            await sb('PATCH', `teams?id=eq.${ours.id}`, { api_team_id: api.id });
          }
          if (!ours && lg.division) unmatched.add(`${api.name} (${lg.name}, id ${api.id})`);
        }
        if (!home && !away) continue; // FA Cup tie between two clubs outside the four divisions
        const ft = fx.score && fx.score.fulltime;
        rows.push({
          id: fx.fixture.id, round_id: round.id, competition: lg.name, kickoff: fx.fixture.date,
          home_team_id: home ? home.id : null, away_team_id: away ? away.id : null,
          home_name: home ? home.name : fx.teams.home.name, away_name: away ? away.name : fx.teams.away.name,
          status: fx.fixture.status.short,
          home_90: ft && ft.home != null ? ft.home : null, away_90: ft && ft.away != null ? ft.away : null,
          updated_at: new Date().toISOString()
        });
      }
    }
    if (rows.length) await sb('POST', 'fixtures?on_conflict=id', rows, { Prefer: 'resolution=merge-duplicates,return=minimal' });

    // A game moved outside the weekend no longer comes back from the API: treat it as postponed.
    if (allOk) {
      const have = await sb('GET', `fixtures?round_id=eq.${round.id}&select=id,status`);
      const seen = new Set(rows.map(r => r.id));
      const gone = have.filter(f => !seen.has(Number(f.id)) && !POSTPONED.includes(f.status)).map(f => f.id);
      if (gone.length) await sb('PATCH', `fixtures?id=in.(${gone.join(',')})`, { status: 'PST' });
    }
    const changed = await sb('POST', 'rpc/sync_apply_results', { p_round_id: round.id });
    log(`Round ${round.number}: ${rows.length} fixtures synced, ${changed} pick results updated.`);
    total += rows.length;
  }
  if (unmatched.size) log(`Could not match these teams (set teams.api_team_id in Supabase if one is ours):\n  ${[...unmatched].join('\n  ')}`);
  if (remaining != null) log(`API-Football requests left today: ${remaining}`);
  return { rounds: rounds.length, fixtures: total, unmatched: [...unmatched] };
}

// Test mode: show what the feed returns for a past weekend. Reads teams only, saves nothing.
async function testRun({ env, fetchFn, season, log, sb }) {
  const from = env.TEST_FROM, to = env.TEST_TO || env.TEST_FROM;
  log(`TEST RUN for ${from} to ${to} (season ${season}). Nothing is saved.\n`);
  const teams = (await sb('GET', 'teams?select=id,name,division,api_team_id')).map(t => ({ ...t, api_team_id: null }));
  const unmatched = new Set(); let n = 0, remaining = null;
  const verdict = (us, them) => us > them ? 'WON' : 'OUT';
  for (const lg of LEAGUES) {
    const r = await fetchFn(`${API}/fixtures?league=${lg.id}&season=${season}&from=${from}&to=${to}&timezone=Europe/London`, { headers: { 'x-apisports-key': env.API_FOOTBALL_KEY } });
    remaining = r.headers.get('x-ratelimit-requests-remaining') ?? remaining;
    const data = await apiJson(r, lg.name);
    const errs = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
    if (!r.ok || (errs && errs.length)) throw new Error(`API-Football error for ${lg.name}: ${(errs && errs.join(' ')) || r.status}`);
    log(`${lg.name}: ${(data.response || []).length} games`);
    for (const fx of data.response || []) {
      const h = matchTeam(fx.teams.home, teams, lg.division), a = matchTeam(fx.teams.away, teams, lg.division);
      for (const [api, ours] of [[fx.teams.home, h], [fx.teams.away, a]]) {
        if (ours) ours.api_team_id = api.id; else if (lg.division) unmatched.add(`${api.name} (${lg.name})`);
      }
      const ft = fx.score && fx.score.fulltime, st = fx.fixture.status.short;
      const hn = h ? h.name : fx.teams.home.name + ' [not ours]', an = a ? a.name : fx.teams.away.name + ' [not ours]';
      let line = `  ${hn} ${ft && ft.home != null ? ft.home + '-' + ft.away : 'v'} ${an} (${st}${st !== 'FT' && ft && ft.home != null ? ', 90 min score shown' : ''})`;
      if (POSTPONED.includes(st)) line += '  -> both picks: POSTPONED, through';
      else if (['FT', 'AET', 'PEN'].includes(st) && ft && ft.home != null)
        line += `  -> pick ${h ? h.name : 'home'}: ${verdict(ft.home, ft.away)}, pick ${a ? a.name : 'away'}: ${verdict(ft.away, ft.home)}`;
      log(line); n++;
    }
  }
  log(`\n${n} games read.`);
  log(unmatched.size ? `Teams not matched to our 92 clubs:\n  ${[...unmatched].join('\n  ')}` : 'Every club in the four divisions matched.');
  if (remaining != null) log(`API-Football requests left today: ${remaining}`);
  return { test: true, games: n, unmatched: [...unmatched] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().catch(e => { console.error(e.message); process.exit(1); });
}
