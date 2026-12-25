(() => {
'use strict';

const CFG = window.LMS_CONFIG || {};
const app = document.getElementById('app');
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
};
const S = {
  token: store.get('lms_token'), name: store.get('lms_name'),
  state: null, admin: null, tab: 'pick', search: '', div: 'All',
  adminRound: null, offset: 0, adminTimer: null,
  joinCode: new URLSearchParams(location.search).get('join') || '',
  loginMode: new URLSearchParams(location.search).get('join') ? 'join' : 'login'
};

/* ---------------- helpers ---------------- */

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'value') n.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') n[k] = !!v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

async function call(fn, args) {
  const headers = { 'Content-Type': 'application/json', apikey: CFG.supabaseKey };
  if (String(CFG.supabaseKey || '').startsWith('eyJ')) headers.Authorization = 'Bearer ' + CFG.supabaseKey;
  let res;
  try {
    res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args || {}) });
  } catch {
    throw new Error('Could not reach the server. Check your connection.');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = (data && data.message) || 'Something went wrong.';
    if (/expired/i.test(msg)) { signOut(true); }
    throw new Error(msg);
  }
  return data;
}

const tz = 'Europe/London';
function parts(iso, opts) {
  const o = {};
  for (const p of new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts }).formatToParts(new Date(iso))) o[p.type] = p.value;
  return o;
}
function fmtDT(iso) {
  const p = parts(iso, { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  return `${p.weekday} ${p.day}/${p.month} ${p.hour}:${p.minute}`;
}
function fmtDTFull(iso) {
  const p = parts(iso, { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  return `${p.weekday} ${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}
function fmtDate(d) {
  const p = parts(d + 'T12:00:00Z', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
  return `${p.weekday} ${p.day}/${p.month}/${p.year}`;
}
function money(n) {
  const v = Number(n || 0);
  return '£' + v.toLocaleString('en-GB', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
}
function now() { return Date.now() + S.offset; }
function countdown(iso) {
  let ms = new Date(iso).getTime() - now();
  if (ms <= 0) return 'Closed';
  const d = Math.floor(ms / 86400000); ms -= d * 86400000;
  const h = Math.floor(ms / 3600000); ms -= h * 3600000;
  const m = Math.floor(ms / 60000);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
function localInput(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let toastTimer;
function toast(msg, bad) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = el('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), bad ? 5000 : 2800);
}

function modal(title, body, actions) {
  return new Promise(resolve => {
    const close = v => { bg.remove(); resolve(v); };
    const bg = el('div', { class: 'modal-bg', onclick: e => { if (e.target === bg) close(null); } },
      el('div', { class: 'modal' },
        el('h3', {}, title), body,
        el('div', { class: 'row' }, actions.map(a =>
          el('button', { class: 'btn ' + (a.cls || ''), onclick: () => close(a.value) }, a.label)))));
    document.body.append(bg);
    const f = bg.querySelector('input'); if (f) f.focus();
  });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied. Paste it into WhatsApp.'); }
  catch {
    const ta = el('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text;
    document.body.append(ta); ta.select();
    try { document.execCommand('copy'); toast('Copied. Paste it into WhatsApp.'); } catch { toast('Could not copy.', true); }
    ta.remove();
  }
}

/* ---------------- data ---------------- */

async function refresh() {
  if (!S.token) return render();
  try {
    const st = await call('get_state', { p_token: S.token });
    S.state = st;
    S.offset = new Date(st.server_now).getTime() - Date.now();
    if (S.tab === 'admin' && st.me.is_admin) S.admin = await call('admin_state', { p_token: S.token });
  } catch (e) {
    if (S.token) toast(e.message, true);
  }
  render();
}

function signOut(expired) {
  if (S.token && !expired) call('logout', { p_token: S.token }).catch(() => {});
  S.token = null; S.state = null; S.admin = null;
  store.set('lms_token', null);
  render();
  if (expired) toast('Please log in again.', true);
}

/* ---------------- login ---------------- */

function renderLogin() {
  const done = r => {
    S.token = r.token; S.name = r.name;
    store.set('lms_token', r.token); store.set('lms_name', r.name);
    S.tab = 'pick';
    if (S.joinCode) history.replaceState(null, '', location.pathname);
    S.joinCode = '';
  };
  const tabs = el('div', { class: 'filters', style: 'justify-content:center;margin:0 0 14px' },
    el('button', { type: 'button', class: S.loginMode === 'login' ? 'on' : '', onclick: () => { S.loginMode = 'login'; render(); } }, 'Log in'),
    el('button', { type: 'button', class: S.loginMode === 'join' ? 'on' : '', onclick: () => { S.loginMode = 'join'; render(); } }, 'New here? Join'));
  const err = el('div', { class: 'err' });
  const pinInput = (ph, ac) => el('input', { class: 'pin', type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '4', autocomplete: ac, placeholder: ph || '••••' });
  let form;
  if (S.loginMode === 'join') {
    const name = el('input', { type: 'text', autocomplete: 'username', maxlength: '20', placeholder: 'Name everyone will see' });
    const pin = pinInput('••••', 'new-password'), pin2 = pinInput('••••', 'new-password');
    const code = el('input', { type: 'text', autocapitalize: 'characters', placeholder: 'From the WhatsApp group', value: S.joinCode });
    const info = el('p', { class: 'muted small', style: 'margin:0 0 12px' }, 'Checking sign-ups…');
    call('sign_up_status').then(st => {
      if (!st) { info.textContent = ''; return; }
      info.textContent = st.open
        ? `Entry ${money(st.entry_fee)}. Sign-ups close ${st.closes ? fmtDTFull(st.closes) : 'at the first deadline'}.`
        : 'Sign-ups are closed. Speak to Lighty if you want in.';
    }).catch(() => { info.textContent = ''; });
    const btn = el('button', { class: 'btn gold', type: 'submit' }, 'Join');
    form = el('form', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = '';
        if (pin.value !== pin2.value) { err.textContent = "The two PINs don't match."; return; }
        btn.disabled = true;
        try {
          const r = await call('sign_up', { p_name: name.value, p_pin: pin.value, p_code: code.value });
          if (!r.ok) { err.textContent = r.error; btn.disabled = false; return; }
          done(r);
          await refresh();
          toast(`You're in, ${r.name}. Remember your PIN.`);
        } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      }
    }, info,
      el('label', { class: 'f' }, 'Your name'), name,
      el('label', { class: 'f' }, 'Choose a 4-digit PIN'), pin,
      el('label', { class: 'f' }, 'PIN again'), pin2,
      el('label', { class: 'f' }, 'Join code'), code,
      btn, err);
  } else {
    const name = el('input', { type: 'text', autocomplete: 'username', placeholder: 'Your name', value: S.name || '' });
    const pin = pinInput('••••', 'current-password');
    const btn = el('button', { class: 'btn gold', type: 'submit' }, 'Log in');
    form = el('form', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = ''; btn.disabled = true;
        try {
          const r = await call('login', { p_name: name.value, p_pin: pin.value });
          if (!r.ok) { err.textContent = r.error; btn.disabled = false; return; }
          done(r);
          await refresh();
        } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
      }
    },
      el('label', { class: 'f' }, 'Name'), name,
      el('label', { class: 'f' }, '4-digit PIN'), pin,
      btn, err,
      el('p', { class: 'muted small', style: 'margin:10px 0 0' }, 'Forgotten your PIN? Ask Lighty to reset it.'));
  }
  return el('div', { class: 'login' },
    el('span', { class: 'kicker' }, 'One pick. One life. One winner.'),
    el('h1', {}, 'Last Man Standing'),
    el('div', { class: 'login-card' }, tabs, form));
}

async function changePin() {
  const inp = ph => el('input', { type: 'password', inputmode: 'numeric', maxlength: '4', placeholder: ph,
    style: 'width:100%;padding:10px;font-size:18px;letter-spacing:6px;text-align:center;border:1px solid #cfd6cf;border-radius:8px;margin:4px 0 10px' });
  const oldP = inp('Current PIN'), newP = inp('New PIN'), newP2 = inp('New PIN again');
  const ok = await modal('Change your PIN', el('div', {}, oldP, newP, newP2,
    el('p', { class: 'muted small', style: 'margin:0' }, 'Any other phones logged in as you will be logged out.')),
    [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Change PIN', cls: 'gold', value: true }]);
  if (!ok) return;
  if (newP.value !== newP2.value) { toast("The new PINs don't match.", true); return; }
  try {
    const r = await call('change_pin', { p_token: S.token, p_old: oldP.value, p_new: newP.value });
    toast(r.ok ? 'PIN changed.' : r.error, !r.ok);
  } catch (e) { toast(e.message, true); }
}

/* ---------------- main shell ---------------- */

function render() {
  const focus = document.activeElement && document.activeElement.id;
  app.replaceChildren();
  if (!CFG.supabaseUrl || /YOUR-PROJECT/.test(CFG.supabaseUrl)) {
    app.append(el('div', { class: 'login' }, el('h1', {}, 'Nearly there'),
      el('p', {}, 'Add your Supabase URL and key to config.js (README step 3).')));
    return;
  }
  if (!S.token) { app.append(renderLogin()); return; }
  if (!S.state) { app.append(el('div', { class: 'loading' }, 'Loading…')); return; }

  const st = S.state, c = st.competition;
  const open = st.open_round;
  const alive = st.players.filter(p => p.sort_alive).length;
  const header = el('header', {},
    el('div', {}, el('div', { class: 'comp' }, c ? c.name : 'Last Man Standing'), el('h1', {}, 'Last Man Standing')),
    el('div', { class: 'who' }, st.me.name, el('br'),
      el('button', { onclick: () => changePin() }, 'PIN'), ' ',
      el('button', { onclick: () => signOut() }, 'Log out')));

  const strip = c ? el('div', { class: 'board-strip' },
    el('div', {}, el('div', { class: 'v' }, money(c.pot)), el('div', { class: 'l' }, 'Pot')),
    el('div', {}, el('div', { class: 'v' }, `${alive}/${c.entrants}`), el('div', { class: 'l' }, 'Still in')),
    el('div', {}, el('div', { class: 'v' }, open ? `R${open.number}` : (st.rounds.length ? `R${st.rounds[st.rounds.length - 1].number}` : '-')), el('div', { class: 'l' }, 'Round')),
    el('div', {}, el('div', { class: 'v cd', 'data-deadline': open ? open.deadline : '' }, open ? countdown(open.deadline) : 'Closed'), el('div', { class: 'l' }, 'Picks close'))) : null;

  const tabs = [['pick', 'My pick'], ['board', 'The board'], ['rules', 'Rules']];
  if (st.me.is_admin) tabs.push(['admin', 'Admin']);
  const nav = el('nav', { class: 'tabs' }, tabs.map(([k, label]) =>
    el('button', { class: S.tab === k ? 'on' : '', onclick: () => switchTab(k) }, label)));

  if (st.me.must_pay && c && c.status === 'active') {
    app.append(el('div', { class: 'wrap' }, header, strip, renderPay()));
    return;
  }

  let content;
  if (S.tab === 'board') content = renderBoard();
  else if (S.tab === 'rules') content = renderRules();
  else if (S.tab === 'admin' && st.me.is_admin) content = renderAdmin();
  else content = renderPick();

  app.append(el('div', { class: 'wrap' }, header, strip, nav, content));
  if (focus) { const f = document.getElementById(focus); if (f) { f.focus(); if (f.setSelectionRange && f.value) f.setSelectionRange(f.value.length, f.value.length); } }
}

async function switchTab(k) {
  S.tab = k;
  if (k === 'admin') { S.admin = null; render(); await loadAdmin(); }
  else render();
  window.scrollTo(0, 0);
}

function statusBanner() {
  const st = S.state, c = st.competition;
  if (!c) return el('div', { class: 'banner info' }, 'No competition has been set up yet.');
  if (c.status === 'won') return el('div', { class: 'banner win' }, el('span', { class: 'big' }, `${c.winner} is the last one standing`), `Wins the ${money(c.pot)} pot.`);
  if (c.status === 'rolled_over') return el('div', { class: 'banner win' }, el('span', { class: 'big' }, 'Everyone left went out'), `The ${money(c.pot)} pot rolls over into a new competition for this group.`);
  return null;
}

/* ---------------- pay to play ---------------- */

function payUrl(link, fee, name) {
  if (!link) return '';
  const ref = `LMS ${name}`;
  try {
    const u = new URL(link);
    if (/(^|\.)monzo\.me$/.test(u.hostname)) {
      const user = u.pathname.split('/').filter(Boolean)[0];
      return `https://monzo.me/${user}/${Number(fee).toFixed(2)}?d=${encodeURIComponent(ref)}`;
    }
  } catch {}
  return link;
}

function renderPay() {
  const st = S.state, c = st.competition;
  const url = payUrl(c.pay_link, c.entry_fee, st.me.name);
  const firstDeadline = (st.rounds[0] || {}).deadline;
  return el('div', {},
    el('div', { class: 'card' },
      el('h2', {}, el('i', { class: 'chip y' }), 'Pay to play'),
      el('div', { class: 'body' },
        el('p', { style: 'margin:0 0 6px;font-size:16px' }, el('b', {}, `You're in, ${st.me.name}.`), ` Pay your ${money(c.entry_fee)} entry to unlock the app and make your picks.`),
        el('p', { class: 'muted small', style: 'margin:0 0 14px' },
          `It goes into the pot (${money(c.pot)} so far). `,
          firstDeadline ? `First picks close ${fmtDTFull(firstDeadline)}. Not paid by then and you're out of this one.` : ''),
        url ? el('a', { class: 'btn gold', href: url, target: '_blank', rel: 'noopener',
          style: 'display:block;text-align:center;text-decoration:none;font-size:17px;padding:14px' }, `Pay ${money(c.entry_fee)} with Monzo`) :
          el('p', { class: 'hint' }, 'Lighty will send you payment details.'),
        el('p', { class: 'muted small', style: 'margin:8px 0 16px' },
          'Pay by card, Apple Pay or Google Pay, or in the Monzo app if you have it. You don\'t need a Monzo account. Your name goes in the reference automatically.'),
        el('button', { class: 'btn', style: 'width:100%;padding:13px', onclick: async () => {
          const ok = await modal("Paid your £" + Number(c.entry_fee).toFixed(0) + "?",
            el('p', { class: 'muted', style: 'margin:0' }, "Only tap this once your payment has gone through. Lighty checks every payment against his account, and anyone who hasn't paid gets locked out again."),
            [{ label: 'Not yet', cls: 'ghost', value: false }, { label: "Yes, I've paid", cls: 'gold', value: true }]);
          if (!ok) return;
          try { S.state = await call('claim_paid', { p_token: S.token }); S.tab = 'pick'; render(); toast("Thanks. You're in. Make your pick."); }
          catch (e) { toast(e.message, true); }
        } }, "I've paid"))),
    renderRules());
}

/* ---------------- my pick ---------------- */

function renderPick() {
  const st = S.state, open = st.open_round, c = st.competition;
  const out = [];
  const b = statusBanner(); if (b) out.push(b);
  if (!c || c.status !== 'active') return el('div', {}, out);

  if (!st.me.entered) {
    out.push(el('div', { class: 'banner info' }, 'You are not entered in this competition. Speak to the organiser.'));
    return el('div', {}, out);
  }
  if (!st.me.alive) {
    const mine = st.players.find(p => p.is_me);
    const outPick = mine && mine.picks.find(p => p.result === 'out');
    out.push(el('div', { class: 'banner out' }, el('span', { class: 'big' }, "You're out"),
      outPick ? `${outPick.team} didn't win in round ${outPick.round}. Follow the rest on the board.` : 'Follow the rest on the board.'));
    return el('div', {}, out);
  }
  if (!open) {
    out.push(el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip y' }), 'Next round'),
      el('div', { class: 'body' }, el('p', { style: 'margin:0' }, "Picks are closed. The next round hasn't been set up yet."))));
    return el('div', {}, out);
  }

  if (st.me.free_entry && !st.me.is_admin) {
    out.push(el('div', { class: 'banner info', style: 'font-weight:500;font-size:13px;padding:9px 12px' },
      "You're in free: you made the final week of the last competition."));
  }
  if (st.me.paid_claimed && !st.me.paid && !st.me.is_admin) {
    out.push(el('div', { class: 'banner info', style: 'font-weight:500;font-size:13px;padding:9px 12px' },
      'Thanks for paying. Lighty will confirm it shortly.'));
  }
  const teams = st.teams;
  const fallback = teams.find(t => t.playable && t.used_round == null);
  const mp = st.my_pick;
  const mpTeam = mp && teams.find(t => t.id === mp.team_id);

  out.push(el('div', { class: 'card' },
    el('h2', {}, el('i', { class: 'chip y' }), `Round ${open.number}${open.label ? ': ' + open.label : ''}`),
    el('div', { class: 'body' },
      el('div', { class: 'mypick' },
        el('div', {},
          el('div', { class: 'muted small' }, 'Your pick'),
          el('div', { class: 'team' }, mp ? mp.team : 'No pick yet'),
          mpTeam && mpTeam.fixture ? el('div', { class: 'muted small' }, fixtureText(mpTeam.fixture)) : null),
        el('div', { class: 'countdown' },
          el('div', { class: 'muted small' }, 'Closes ' + fmtDT(open.deadline)),
          el('div', { class: 'v cd', 'data-deadline': open.deadline }, countdown(open.deadline)))),
      el('div', { class: 'muted small', style: 'margin-top:8px' },
        `Games from ${fmtDate(open.window_start)} to ${fmtDate(open.window_end)}. You can change your pick until the deadline.`),
      !mp && fallback ? el('div', { class: 'hint' }, `Miss the deadline and you'll get ${fallback.name}.`) : null,
      !open.has_fixtures ? el('div', { class: 'hint' }, "Fixtures aren't loaded for this round yet, so check your team is playing that weekend.") : null)));

  const listBox = el('div', {});
  const drawList = () => listBox.replaceChildren(teamList(teams, mp));
  const search = el('input', { id: 'teamsearch', type: 'search', placeholder: 'Search teams', value: S.search,
    oninput: e => { S.search = e.target.value; drawList(); } });
  const divs = ['All', 'Premier League', 'Championship', 'League One', 'League Two'];
  const filt = el('div', { class: 'filters' }, search, divs.map(d =>
    el('button', { class: S.div === d ? 'on' : '', onclick: () => { S.div = d; render(); } }, d === 'All' ? 'All' : d.replace('Premier League', 'Prem'))));
  drawList();
  out.push(el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip g' }), 'Pick your team'),
    el('div', { class: 'body' }, filt, listBox)));
  return el('div', {}, out);
}

function fixtureText(f) {
  if (!f) return '';
  return `v ${f.opponent} (${f.home ? 'H' : 'A'}) · ${fmtDT(f.kickoff)}${f.competition && /cup/i.test(f.competition) ? ' · ' + f.competition : ''}`;
}

function teamList(teams, mp) {
  const q = S.search.trim().toLowerCase();
  const divs = ['Premier League', 'Championship', 'League One', 'League Two'];
  const frag = [];
  const hideNoGame = S.state.open_round && S.state.open_round.has_fixtures;
  const hiddenCount = hideNoGame ? teams.filter(t => !t.playable).length : 0;
  for (const d of divs) {
    if (S.div !== 'All' && S.div !== d) continue;
    const list = teams.filter(t => t.division === d && (!q || t.name.toLowerCase().includes(q))
      && (S.showAll || !hideNoGame || t.playable || (mp && mp.team_id === t.id)));
    if (!list.length) continue;
    frag.push(el('div', { class: 'div-head' }, d));
    for (const t of list) {
      const mine = mp && mp.team_id === t.id;
      const used = t.used_round != null;
      const noGame = !t.playable;
      const tag = mine ? el('span', { class: 'tag mine' }, 'Your pick')
        : used ? el('span', { class: 'tag used' }, `Used R${t.used_round}`)
        : noGame ? el('span', { class: 'tag nogame' }, 'No game') : null;
      frag.push(el('button', {
        class: 'team-row' + (mine ? ' mine' : ''), disabled: used || noGame || mine,
        onclick: () => choose(t)
      }, el('div', {}, el('div', { class: 'nm' }, t.name), t.fixture ? el('div', { class: 'fx' }, fixtureText(t.fixture)) : null), tag));
    }
  }
  if (!frag.length) frag.push(el('p', { class: 'muted' }, 'No teams match.'));
  if (hiddenCount) frag.push(el('button', { class: 'btn ghost sm', style: 'margin-top:8px',
    onclick: () => { S.showAll = !S.showAll; render(); } },
    S.showAll ? 'Hide teams with no game' : `Show ${hiddenCount} teams with no game this round`));
  return el('div', {}, frag);
}

async function choose(t) {
  const ok = await modal(`Pick ${t.name}?`,
    el('p', { class: 'muted', style: 'margin:0' },
      t.fixture ? fixtureText(t.fixture) + '. ' : '',
      'They must win in 90 minutes. You can change your pick until the deadline, but each team can only be used once.'),
    [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Confirm pick', cls: 'gold', value: true }]);
  if (!ok) return;
  try {
    S.state = await call('submit_pick', { p_token: S.token, p_team_id: t.id });
    toast(`Locked in: ${t.name}`);
    render();
  } catch (e) { toast(e.message, true); refresh(); }
}

/* ---------------- board ---------------- */

function renderBoard() {
  const st = S.state, c = st.competition;
  const out = [];
  const b = statusBanner(); if (b) out.push(b);
  if (!c) return el('div', {}, out);
  const rounds = st.rounds.filter(r => r.revealed || (st.open_round && r.id === st.open_round.id));
  const head = el('tr', {}, el('th', { class: 'pl' }, 'Player'), rounds.map(r => el('th', {}, `R${r.number}`)), el('th', {}, 'Status'));
  const rows = st.players.map(p => {
    const outPick = p.picks.find(x => x.result === 'out' && rounds.find(r => r.number === x.round && r.revealed));
    const status = c.winner === p.name && c.status === 'won' ? el('span', { class: 'status champ' }, 'Winner')
      : p.sort_alive ? el('span', { class: 'status in' }, 'In')
      : el('span', { class: 'status gone' }, `Out R${p.elim || (outPick && outPick.round) || ''}`);
    return el('tr', { class: (p.is_me ? 'me ' : '') + (p.sort_alive ? '' : 'dead') },
      el('td', { class: 'pl' }, p.name),
      rounds.map(r => {
        const pk = p.picks.find(x => x.round === r.number);
        if (!r.revealed && !p.is_me) return el('td', {}, p.picked_open ? el('span', { class: 'cell hidden' }, 'Picked') : (p.sort_alive ? '-' : ''));
        if (!pk) return el('td', {}, '');
        return el('td', {}, el('button', { class: 'cell tap ' + pk.result, title: 'Match details', onclick: () => matchCard(p.name, pk) },
          pk.team, pk.auto ? el('sup', {}, 'auto') : null));
      }),
      el('td', {}, status));
  });
  out.push(el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip b' }), 'Week by week'),
    el('div', { class: 'body' },
      rounds.length ? el('div', { class: 'grid-wrap' }, el('table', { class: 'grid' }, el('thead', {}, head), el('tbody', {}, rows)))
        : el('p', { class: 'muted', style: 'margin:0' }, 'No rounds yet.'),
      el('div', { class: 'legend' },
        el('span', { class: 'cell won' }, 'Won'), el('span', { class: 'cell out' }, 'Out'),
        el('span', { class: 'cell postponed' }, 'Postponed'), el('span', { class: 'cell pending' }, 'Waiting'),
        el('span', { class: 'cell hidden' }, 'Hidden until deadline')),
      st.open_round ? el('p', { class: 'muted small' }, `Round ${st.open_round.number} picks are revealed at ${fmtDT(st.open_round.deadline)}.`) : null,
      lastRevealed() ? el('div', { style: 'margin-top:12px' },
        el('button', { class: 'btn ghost sm', onclick: () => copyText(summaryText(lastRevealed())) }, 'Copy latest round for WhatsApp')) : null)));
  return el('div', {}, out);
}

const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
const STATUS_TEXT = { NS: 'Not started', FT: 'Full time', AET: 'After extra time', PEN: 'After penalties', PST: 'Postponed', CANC: 'Cancelled', ABD: 'Abandoned' };

function formBadges(form) {
  if (!form) return el('span', { class: 'muted small' }, 'No form yet');
  return el('span', { class: 'form' }, form.split('').map(r => el('i', { class: 'f' + r }, r)));
}

// Tap a pick on the board: who they played, where, and how both sides were going in.
function matchCard(player, pk) {
  const m = pk.match;
  let body;
  if (!m) body = el('p', {}, "This game's details haven't loaded yet.");
  else {
    const side = home => {
      const picked = home === m.is_home;
      const pos = home ? m.home_pos : m.away_pos, div = home ? m.home_div : m.away_div;
      return el('div', { class: 'mc-team' + (picked ? ' picked' : '') },
        el('div', { class: 'mc-top' },
          el('span', { class: 'mc-ha' }, home ? 'Home' : 'Away'),
          el('span', { class: 'mc-nm' }, home ? m.home : m.away),
          picked ? el('span', { class: 'tag' }, 'Picked') : null),
        el('div', { class: 'mc-stats' },
          el('span', {}, pos ? `${ordinal(pos)} in ${div === 'Premier League' || div === 'Championship' ? 'the ' + div : div || 'the league'}` : div ? div : 'Outside the four divisions'),
          formBadges(home ? m.home_form : m.away_form)));
    };
    const played = m.home_90 != null;
    const opp = m.is_home ? m.away : m.home;
    body = el('div', {},
      el('p', { class: 'muted small', style: 'margin:0 0 10px' },
        `${m.competition} · ${fmtDTFull(m.kickoff)}`),
      el('p', { style: 'margin:0 0 12px;font-weight:600' },
        `${pk.team} ${m.is_home ? 'at home to' : 'away at'} ${opp}`),
      side(true), side(false),
      el('p', { class: 'muted small', style: 'margin:12px 0 0' },
        played ? `${m.home} ${m.home_90}-${m.away_90} ${m.away} after 90 minutes` + (m.status !== 'FT' ? ` (${(STATUS_TEXT[m.status] || m.status).toLowerCase()})` : '') + '.'
               : (STATUS_TEXT[m.status] || m.status || 'Not started') + '.'),
      el('p', { class: 'muted small', style: 'margin:4px 0 0' }, 'Position and last five league results going into the game, oldest first.'));
  }
  modal(`${pk.team}`, el('div', {}, el('p', { class: 'muted', style: 'margin:0 0 10px' }, `${player}'s pick, round ${pk.round}${pk.auto ? ' (given automatically)' : ''}`), body),
    [{ label: 'Close', cls: 'ghost', value: null }]);
}

function lastRevealed() {
  const r = S.state.rounds.filter(r => r.revealed);
  return r.length ? r[r.length - 1] : null;
}

function summaryText(round) {
  const st = S.state, c = st.competition;
  const icon = { won: '✅', out: '❌', postponed: '⏸️', pending: '⏳' };
  const lines = [`*Last Man Standing: Round ${round.number}${round.label ? ' (' + round.label + ')' : ''}*`];
  for (const p of st.players) {
    const pk = p.picks.find(x => x.round === round.number);
    if (!pk) continue;
    lines.push(`${icon[pk.result] || ''} ${p.name}: ${pk.team}${pk.auto ? ' (auto)' : ''}${pk.result === 'postponed' ? ' (postponed, through)' : ''}`);
  }
  const alive = st.players.filter(p => p.sort_alive).length;
  lines.push('');
  if (c.status === 'won') lines.push(`🏆 ${c.winner} wins ${money(c.pot)}`);
  else if (c.status === 'rolled_over') lines.push(`Everyone went out. ${money(c.pot)} rolls over.`);
  else lines.push(`Still in: ${alive} of ${c.entrants} · Pot ${money(c.pot)}`);
  if (st.open_round) lines.push(`Next picks due ${fmtDT(st.open_round.deadline)}`);
  return lines.join('\n');
}

/* ---------------- rules ---------------- */

function renderRules() {
  const sec = (chip, title, items, start) => [
    el('h3', {}, el('i', { class: 'chip ' + chip, style: 'width:9px;height:12px;border-radius:2px;display:inline-block' }), title),
    el('ol', { start }, items.map(i => el('li', {}, i)))];
  return el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip w' }), 'The rules'),
    el('div', { class: 'body rules' },
      sec('w', 'Entry', ['£20 each, paid to Matt before the first pick deadline. Last one standing takes the whole pot.'], 1),
      sec('y', 'Picking', [
        'Each week, pick one team to win from the Premier League, Championship, League One or League Two.',
        "Your team must win in 90 minutes. Draw or lose and you're out. Extra time and penalties don't count.",
        'You can only use each team once.',
        "Submit your pick in the app by 6pm Friday, or an hour before the first game if one kicks off earlier (bank holidays). Everyone's picks are revealed once the deadline passes.",
        "Miss the deadline and you'll get the first team alphabetically from those four divisions that you haven't used yet and that has a game."], 2),
      sec('b', 'Which games count', [
        'Weekend fixtures only, Friday to Monday.',
        'FA Cup games count if played Friday to Monday, but only the 90-minute result counts.',
        'International weekends are skipped.',
        'Over Christmas, New Year and Easter, a round still runs Friday to Monday. The app shows when picks close.'], 7),
      sec('r', 'Postponements', [
        "If your team's game is postponed or abandoned, you go through and can still use that team later.",
        "The app won't let you pick a game that's already been postponed."], 11),
      sec('g', 'Winning', [
        'The last person left wins the pot.',
        'If everyone left goes out in the same week, the pot rolls over into a new competition. Only players from this one can enter it. Those who went out in that final week get in free; everyone else pays £20. Every team is available again.',
        "The app shows everyone's picks each week and which teams you've used."], 13),
      el('p', { style: 'margin:16px 0 0' }, el('a', { href: 'rules.pdf', target: '_blank', rel: 'noopener' }, 'Download the rules (PDF)'))));
}

/* ---------------- admin ---------------- */

async function loadAdmin() {
  try { S.admin = await call('admin_state', { p_token: S.token }); }
  catch (e) { toast(e.message, true); }
  render();
}

async function act(fn, args, okMsg) {
  try {
    const r = await call(fn, { p_token: S.token, ...args });
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
    S.state = await call('get_state', { p_token: S.token });
    await loadAdmin();
    return r;
  } catch (e) { toast(e.message, true); return undefined; }
}

function renderAdmin() {
  const A = S.admin;
  if (!A) return el('div', { class: 'loading' }, 'Loading admin…');
  return el('div', {}, adminCompetition(A), adminRounds(A), adminPlayers(A));
}

function adminCompetition(A) {
  const c = A.competition;
  const body = el('div', { class: 'body' });
  if (c) {
    body.append(el('div', { class: 'list-row' }, el('div', {}, el('div', { class: 'nm' }, c.name),
      el('div', { class: 'muted small' }, `Entry ${money(c.entry_fee)} · Carried in ${money(c.carried_pot)} · Pot ${money(c.pot)} received` +
        (Number(c.pot_due) > 0 ? ` · ${money(c.pot_due)} still to collect` : '')),
      el('div', { class: 'muted small' }, `Paid: ${A.players.filter(p => p.entered && p.paid && !p.free_entry).length} of ${A.players.filter(p => p.entered && !p.free_entry).length}` +
        (A.players.some(p => p.entered && p.free_entry) ? ` · Free entry: ${A.players.filter(p => p.entered && p.free_entry).length}` : '') +
        (A.players.some(p => p.entered && p.paid_claimed && !p.paid) ? ` · Says paid, to check: ${A.players.filter(p => p.entered && p.paid_claimed && !p.paid).length}` : ''))),
      el('span', { class: 'status ' + (c.status === 'active' ? 'in' : 'champ') },
        c.status === 'active' ? 'Running' : c.status === 'won' ? `Won by ${c.winner}` : 'Rolled over')));
  }
  if (c && c.status === 'active') {
    const code = el('input', { value: c.join_code || '', placeholder: 'e.g. LIGHTY26', autocapitalize: 'characters' });
    const link = c.join_code ? `${location.origin}${location.pathname}?join=${encodeURIComponent(c.join_code)}` : '';
    const firstDeadline = (A.rounds[0] || {}).deadline;
    const invite = () => [
      '🏆 *Last Man Standing* is on!',
      `${money(c.entry_fee)} entry, pick one team to win each weekend, last one standing takes the pot.`,
      '', `Join here: ${link}`, 'Pick a name and a 4-digit PIN.',
      firstDeadline ? `Sign-ups and first picks close ${fmtDTFull(firstDeadline)}.` : '',
      'Rules are in the app.'].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
    body.append(el('div', { style: 'margin-top:12px' },
      el('div', { class: 'nm', style: 'font-weight:700' }, 'Sign-ups'),
      el('p', { class: 'muted small', style: 'margin:2px 0 8px' }, c.signups_open
        ? `Open: anyone with the code can join until ${firstDeadline ? fmtDTFull(firstDeadline) : 'the first deadline'}. New players show as unpaid below.`
        : c.carried_pot > 0 ? 'Closed: a rollover competition is only for players from the last one. Add them below.'
        : c.join_code ? 'Closed: the first pick deadline has passed. You can still add players by hand.'
        : 'Closed. Set a join code to let people sign themselves up.'),
      el('div', { class: 'row' },
        el('label', { class: 'f' }, 'Join code', code),
        el('button', { class: 'btn', onclick: () => act('admin_set_join_code', { p_code: code.value }, code.value.trim() ? 'Join code saved.' : 'Sign-ups switched off.') }, 'Save'),
        c.join_code ? el('button', { class: 'btn ghost', onclick: () => act('admin_set_join_code', { p_code: '' }, 'Sign-ups switched off.') }, 'Turn off') : null),
      (() => {
        const pl = el('input', { value: c.pay_link || '', placeholder: 'https://monzo.me/yourname' });
        return el('div', { class: 'row', style: 'margin-top:8px' },
          el('label', { class: 'f' }, 'Payment link (players see a Pay button with their name as the reference)', pl),
          el('button', { class: 'btn', onclick: () => act('admin_set_pay_link', { p_link: pl.value }, 'Payment link saved.') }, 'Save'));
      })(),
      c.signups_open ? el('div', { class: 'row', style: 'margin-top:8px' },
        el('button', { class: 'btn gold', onclick: () => copyText(invite()) }, 'Copy invite for WhatsApp'),
        el('button', { class: 'btn ghost', onclick: () => copyText(link) }, 'Copy link')) : null));
  }
  if (!c || c.status !== 'active') {
    const rolled = c && c.status === 'rolled_over';
    const entered = new Set(A.players.filter(p => p.entered).map(p => p.id));
    const lastOut = Math.max(0, ...A.players.filter(p => p.entered && p.eliminated_round).map(p => p.eliminated_round));
    const finalist = p => rolled && lastOut > 0 && p.eliminated_round === lastOut;
    const name = el('input', { value: rolled ? 'Last Man Standing (rollover)' : 'Last Man Standing' });
    const fee = el('input', { type: 'number', min: '0', step: '1', value: c ? c.entry_fee : 20 });
    const boxes = A.players
      .filter(p => !rolled || entered.has(p.id))
      .map(p => el('label', { class: 'cb', style: 'margin:0 12px 6px 0' }, el('input', { type: 'checkbox', value: p.id, checked: entered.has(p.id) || !c }), p.name,
        finalist(p) ? el('span', { class: 'muted small' }, ' (free entry)') : null));
    body.append(el('div', { style: 'margin-top:12px' },
      el('div', { class: 'nm', style: 'font-weight:700' }, 'Start a new competition'),
      rolled ? el('p', { class: 'muted small' }, `${money(c.pot)} carries over. Only players from the last competition can join. Those who went out in the final week get in free; everyone else pays ${money(c.entry_fee)}.`) : null,
      el('div', { class: 'row' }, el('label', { class: 'f' }, 'Name', name), el('label', { class: 'f', style: 'flex:0 0 110px' }, 'Entry (£)', fee)),
      el('div', { style: 'margin:10px 0' }, boxes),
      el('button', { class: 'btn gold', onclick: () => {
        const ids = boxes.map(b => b.querySelector('input')).filter(i => i.checked).map(i => i.value);
        act('admin_new_competition', { p_name: name.value, p_entry_fee: Number(fee.value), p_player_ids: ids }, 'New competition started.');
      } }, 'Start competition')));
  }
  return el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip w' }), 'Competition'), body);
}

function roundForm(r) {
  const label = el('input', { value: r ? r.label || '' : '' , placeholder: 'e.g. Weekend of 02/01' });
  const ws = el('input', { type: 'date', value: r ? r.window_start : '' });
  const we = el('input', { type: 'date', value: r ? r.window_end : '' });
  const dl = el('input', { type: 'datetime-local', value: r ? localInput(r.deadline) : '' });
  ws.addEventListener('change', () => {
    if (!ws.value || r) return;
    const d = new Date(ws.value + 'T12:00:00');
    const end = new Date(d); end.setDate(d.getDate() + 3); we.value = end.toISOString().slice(0, 10);
    const dead = new Date(d); dead.setDate(d.getDate()); dead.setHours(18, 0, 0, 0);
    dl.value = localInput(dead.toISOString());
  });
  const body = el('div', {},
    el('p', { class: 'muted small', style: 'margin:0 0 8px' }, 'Pick the Friday the weekend starts. End date and a 6pm Friday deadline fill in for you.'),
    el('label', { class: 'f' }, 'Label (optional)', label),
    el('div', { class: 'row', style: 'margin-top:8px' }, el('label', { class: 'f' }, 'Games from', ws), el('label', { class: 'f' }, 'Games to', we)),
    el('label', { class: 'f', style: 'margin-top:8px' }, 'Pick deadline (UK time)', dl));
  return { body, values: () => ({ p_label: label.value, p_window_start: ws.value, p_window_end: we.value, p_deadline: dl.value ? new Date(dl.value).toISOString() : null }) };
}

async function editRound(r) {
  const f = roundForm(r);
  const ok = await modal(r ? `Edit round ${r.number}` : 'New round', f.body,
    [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Save', cls: 'gold', value: true }]);
  if (!ok) return;
  const v = f.values();
  if (!v.p_window_start || !v.p_window_end || !v.p_deadline) { toast('Fill in the dates and deadline.', true); return; }
  await act('admin_save_round', { p_round_id: r ? r.id : null, ...v }, 'Round saved.');
}

function adminRounds(A) {
  const c = A.competition;
  const body = el('div', { class: 'body' });
  if (!c) return el('div');
  const rounds = A.rounds;
  if (S.adminRound == null || !rounds.find(r => r.id === S.adminRound)) {
    const firstOpen = rounds.find(r => !r.confirmed);
    S.adminRound = firstOpen ? firstOpen.id : (rounds.length ? rounds[rounds.length - 1].id : null);
  }
  body.append(el('div', {},
    rounds.map(r => el('span', { class: 'round-pill' + (r.id === S.adminRound ? ' on' : ''), onclick: () => { S.adminRound = r.id; render(); } },
      `R${r.number}${r.confirmed ? ' ✓' : ''}`)),
    c.status === 'active' ? el('span', { class: 'round-pill', onclick: () => editRound(null) }, '+ New round') : null));

  const r = rounds.find(x => x.id === S.adminRound);
  if (r) body.append(adminRoundDetail(A, r));
  else body.append(el('p', { class: 'muted' }, 'No rounds yet. Add one.'));
  return el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip y' }), 'Rounds and results'), body);
}

function adminRoundDetail(A, r) {
  const wrap = el('div', { style: 'margin-top:6px' });
  wrap.append(el('div', { class: 'list-row' },
    el('div', {},
      el('div', { class: 'nm' }, `Round ${r.number}${r.label ? ': ' + r.label : ''}`),
      el('div', { class: 'muted small' }, `Games ${fmtDate(r.window_start)} to ${fmtDate(r.window_end)}`),
      el('div', { class: 'muted small' }, `Deadline ${fmtDTFull(r.deadline)} · ${r.fixtures} fixtures loaded`)),
    el('div', { class: 'row' },
      !r.confirmed ? el('button', { class: 'btn ghost sm', onclick: () => editRound(r) }, 'Edit') : null,
      !r.confirmed ? el('button', { class: 'btn ghost sm', onclick: async () => {
        const ok = await modal(`Delete round ${r.number}?`, el('p', {}, 'Any picks for this round are deleted too.'),
          [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Delete', cls: 'red', value: true }]);
        if (ok) act('admin_delete_round', { p_round_id: r.id }, 'Round deleted.');
      } }, 'Delete') : null)));

  const entrants = A.players.filter(p => p.entered && (p.eliminated_round == null || p.eliminated_round >= r.number));
  if (!r.revealed) {
    const picked = new Set(r.picks.map(p => p.player_id));
    wrap.append(el('p', { class: 'muted small' }, 'Picks stay hidden from everyone, you included, until the deadline.'));
    for (const p of entrants) wrap.append(el('div', { class: 'list-row' }, el('span', {}, p.name),
      el('span', { class: 'tag ' + (picked.has(p.id) ? 'mine' : 'used') }, picked.has(p.id) ? 'Picked' : 'Not yet')));
    return wrap;
  }

  for (const pk of r.picks) {
    const sel = el('select', { disabled: r.confirmed, onchange: e => act('admin_set_pick', { p_round_id: r.id, p_player: pk.player_id, p_team_id: Number(e.target.value) }, 'Pick changed.') },
      A.teams.map(t => el('option', { value: t.id, selected: t.id === pk.team_id }, t.name)));
    const seg = el('div', { class: 'seg' }, [['won', 'Won'], ['out', 'Out'], ['postponed', 'PP'], ['pending', 'Waiting']].map(([v, l]) =>
      el('button', { class: (pk.result === v && (v !== 'pending' || !pk.manual) ? 'on ' : '') + v, disabled: r.confirmed,
        title: v === 'pending' ? 'Clear a result set by hand and go back to the fixture feed' : '',
        onclick: () => act('admin_set_result', { p_pick_id: pk.id, p_result: v }) }, l)));
    wrap.append(el('div', { class: 'pick-admin' },
      el('div', { class: 'row', style: 'justify-content:space-between;align-items:center' },
        el('span', { class: 'nm', style: 'font-weight:600' }, pk.player, pk.auto ? el('span', { class: 'muted small' }, ' (auto)') : null), seg),
      el('div', { class: 'row', style: 'align-items:center' }, sel,
        el('span', { class: 'muted small' }, pk.fixture || 'No fixture loaded'),
        pk.manual ? el('span', { class: 'tag used' }, 'Set by hand') : null)));
  }
  const missing = entrants.filter(p => !r.picks.find(x => x.player_id === p.id));
  for (const p of missing) {
    const sel = el('select', {}, el('option', { value: '' }, 'Choose team'), A.teams.map(t => el('option', { value: t.id }, t.name)));
    wrap.append(el('div', { class: 'pick-admin' }, el('span', { class: 'nm' }, p.name, el('span', { class: 'muted small' }, ' has no pick')),
      el('div', { class: 'row' }, sel, el('button', { class: 'btn sm', onclick: () => sel.value && act('admin_set_pick', { p_round_id: r.id, p_player: p.id, p_team_id: Number(sel.value) }, 'Pick added.') }, 'Add'))));
  }

  wrap.append(el('p', { class: 'muted small', style: 'margin:10px 0 0' }, r.confirmed
    ? 'Confirmed. Reopen it if a result needs correcting.'
    : 'Results come in from LiveScore. The round confirms itself once every pick has a result, and the next round is set up automatically. Use the buttons only to step in.'));
  wrap.append(el('div', { class: 'row', style: 'margin-top:12px' },
    !r.confirmed ? el('button', { class: 'btn ghost', onclick: () => act('admin_apply_results', { p_round_id: r.id }, n => `${n} result${n === 1 ? '' : 's'} updated from fixtures.`) }, 'Pull results from fixtures') : null,
    !r.confirmed ? el('button', { class: 'btn gold', onclick: async () => {
      const ok = await modal(`Confirm round ${r.number}?`, el('p', {}, 'Anyone marked Out is knocked out. If one player is left they win; if everyone left is out, the pot rolls over.'),
        [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Confirm', cls: 'gold', value: true }]);
      if (ok) act('admin_confirm_round', { p_round_id: r.id }, res => res.outcome === 'won' ? 'We have a winner!' : res.outcome === 'rolled_over' ? 'Everyone went out. Pot rolls over.' : `Round confirmed. ${res.knocked_out} knocked out.`);
    } }, 'Confirm round') : el('button', { class: 'btn ghost', onclick: () => act('admin_reopen_round', { p_round_id: r.id }, 'Round reopened.') }, 'Reopen round'),
    el('button', { class: 'btn ghost', onclick: () => {
      const sr = S.state.rounds.find(x => x.id === r.id);
      copyText(summaryText(sr || r));
    } }, 'Copy for WhatsApp')));
  return wrap;
}

function adminPlayers(A) {
  const name = el('input', { placeholder: 'Name' });
  const pin = el('input', { inputmode: 'numeric', maxlength: '4', placeholder: '4 digits' });
  const enter = el('input', { type: 'checkbox', checked: true });
  const body = el('div', { class: 'body' },
    el('div', { class: 'row' },
      el('label', { class: 'f' }, 'Name', name),
      el('label', { class: 'f', style: 'flex:0 0 110px' }, 'PIN', pin),
      el('button', { class: 'btn', onclick: async () => {
        const r = await act('admin_save_player', { p_name: name.value, p_pin: pin.value, p_enter: enter.checked }, `${name.value} added. Send them the link and PIN ${pin.value}.`);
        if (r !== undefined) { name.value = ''; pin.value = ''; }
      } }, 'Add player')),
    el('label', { class: 'cb', style: 'margin-top:6px' }, enter, 'Enter them in the current competition'),
    el('button', { class: 'btn ghost sm', style: 'margin:8px 0 6px', onclick: () => { pin.value = String(Math.floor(1000 + Math.random() * 9000)); } }, 'Random PIN'),
    el('div', { style: 'margin-top:6px' }, A.players.map(p =>
      el('div', { class: 'list-row' },
        el('div', {}, el('span', { class: 'nm' }, p.name), p.is_admin ? el('span', { class: 'muted small' }, ' (admin)') : null,
          p.locked ? el('span', { class: 'tag used', style: 'margin-left:6px' }, 'Locked out') : null,
          p.entered && p.free_entry ? el('span', { class: 'tag', style: 'margin-left:6px' }, 'Free entry') : null,
          p.entered && p.paid_claimed && !p.paid ? el('span', { class: 'tag', style: 'margin-left:6px;background:var(--gold);color:#3d2c00' }, 'Says paid') : null,
          p.eliminated_round ? el('span', { class: 'muted small' }, ` · out R${p.eliminated_round}`) : null),
        el('div', { class: 'row', style: 'align-items:center' },
          el('label', { class: 'cb' }, el('input', { type: 'checkbox', checked: p.entered, onchange: async e => {
            if (!e.target.checked) {
              const ok = await modal(`Remove ${p.name}?`, el('p', {}, 'Their entry and picks in this competition are deleted.'),
                [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Remove', cls: 'red', value: true }]);
              if (!ok) { e.target.checked = true; return; }
            }
            act('admin_set_entry', { p_player: p.id, p_entered: e.target.checked, p_paid: p.paid });
          } }), 'Entered'),
          el('label', { class: 'cb' }, el('input', { type: 'checkbox', checked: p.paid, disabled: !p.entered,
            onchange: e => act('admin_set_entry', { p_player: p.id, p_entered: true, p_paid: e.target.checked }) }), 'Paid'),
          el('button', { class: 'btn ghost sm', onclick: async () => {
            const inp = el('input', { inputmode: 'numeric', maxlength: '4', style: 'width:100%;padding:10px;font-size:18px;border:1px solid #cfd6cf;border-radius:8px', value: String(Math.floor(1000 + Math.random() * 9000)) });
            const ok = await modal(`New PIN for ${p.name}`, el('div', {}, inp, el('p', { class: 'muted small' }, 'This also logs them out everywhere.')),
              [{ label: 'Cancel', cls: 'ghost', value: false }, { label: 'Set PIN', cls: 'gold', value: true }]);
            if (ok) act('admin_save_player', { p_name: p.name, p_pin: inp.value, p_enter: false }, `PIN for ${p.name} is now ${inp.value}.`);
          } }, 'Reset PIN'))))));
  return el('div', { class: 'card' }, el('h2', {}, el('i', { class: 'chip g' }), 'Players'), body);
}

/* ---------------- timers ---------------- */

setInterval(() => {
  document.querySelectorAll('.cd').forEach(n => { if (n.dataset.deadline) n.textContent = countdown(n.dataset.deadline); });
  // when a deadline passes, refresh so auto-picks and reveals show
  const o = S.state && S.state.open_round;
  if (o && new Date(o.deadline).getTime() <= now()) refresh();
}, 20000);
setInterval(() => {
  if (document.visibilityState === 'visible' && S.token && S.tab !== 'admin' && !document.querySelector('.modal-bg')) refresh();
}, 120000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.token && S.tab !== 'admin') refresh(); });

// Opened an invite link while already logged in: say so, and tidy the address.
if (S.token && S.joinCode) {
  history.replaceState(null, '', location.pathname);
  S.joinCode = ''; S.loginMode = 'login';
  setTimeout(() => toast(`You're already in as ${S.name || 'yourself'}. To see the join screen, log out or use a private window.`), 600);
}

render();
refresh();
})();
