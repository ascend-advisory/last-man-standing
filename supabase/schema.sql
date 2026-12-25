-- =====================================================================
-- Last Man Standing: Supabase database
-- Paste this whole file into Supabase > SQL Editor and click Run.
-- Safe to run once on a new project.
-- =====================================================================

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table competitions (
  id            serial primary key,
  name          text not null,
  entry_fee     numeric(10,2) not null default 20,
  carried_pot   numeric(10,2) not null default 0,
  status        text not null default 'active' check (status in ('active','won','rolled_over')),
  winner_id     uuid,
  join_code     text,                -- players sign themselves up with this; null = sign-ups closed
  pay_link      text,                -- Monzo.me (or similar) link players pay their entry through
  created_at    timestamptz not null default now()
);

create table players (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  pin_hash      text not null,
  is_admin      boolean not null default false,
  failed_logins int not null default 0,
  locked_until  timestamptz,
  created_at    timestamptz not null default now()
);
create unique index players_name_key on players (lower(name));

create table entries (
  competition_id   int  not null references competitions on delete cascade,
  player_id        uuid not null references players on delete cascade,
  paid             boolean not null default false,
  paid_claimed     boolean not null default false,   -- player tapped "I've paid", not yet checked
  free_entry       boolean not null default false,   -- went out in the final week of a rolled-over competition
  eliminated_round int,
  primary key (competition_id, player_id)
);

create table sessions (
  token      text primary key,
  player_id  uuid not null references players on delete cascade,
  expires_at timestamptz not null
);

create table teams (
  id          serial primary key,
  name        text not null unique,
  division    text not null,
  api_team_id int unique
);

create table rounds (
  id             serial primary key,
  competition_id int  not null references competitions on delete cascade,
  number         int  not null,
  label          text,
  window_start   date not null,
  window_end     date not null,
  deadline       timestamptz not null,
  autopicked     boolean not null default false,
  confirmed      boolean not null default false,
  unique (competition_id, number)
);

create table fixtures (
  id           bigint primary key,          -- API-Football fixture id
  round_id     int references rounds on delete cascade,
  competition  text,
  kickoff      timestamptz,
  home_team_id int references teams,
  away_team_id int references teams,
  home_name    text,
  away_name    text,
  status       text,                         -- NS, FT, AET, PEN, PST, CANC, ABD ...
  home_90      int,                          -- score at 90 minutes
  away_90      int,
  home_pos     smallint,                     -- league position and last-5 form going into the game
  away_pos     smallint,                     -- (snapshotted by the sync until kick-off)
  home_form    text,                         -- e.g. 'WWDLW', oldest first
  away_form    text,
  updated_at   timestamptz not null default now()
);
create index fixtures_round_idx on fixtures (round_id);

create table picks (
  id            serial primary key,
  round_id      int  not null references rounds on delete cascade,
  player_id     uuid not null references players on delete cascade,
  team_id       int  not null references teams,
  auto          boolean not null default false,
  result        text not null default 'pending' check (result in ('pending','won','out','postponed')),
  result_manual boolean not null default false,
  updated_at    timestamptz not null default now(),
  unique (round_id, player_id)
);

-- Nobody reads or writes tables directly from the browser. Everything goes
-- through the functions below, which check the PIN session and the deadline.
alter table competitions enable row level security;
alter table players      enable row level security;
alter table entries      enable row level security;
alter table sessions     enable row level security;
alter table teams        enable row level security;
alter table rounds       enable row level security;
alter table fixtures     enable row level security;
alter table picks        enable row level security;

-- ---------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------

create or replace function _me(p_token text) returns players
language plpgsql security definer set search_path = public, extensions as $$
declare p players;
begin
  select pl.* into p
    from sessions s join players pl on pl.id = s.player_id
   where s.token = p_token and s.expires_at > now();
  if not found then
    raise exception 'Your login has expired. Please log in again.';
  end if;
  return p;
end $$;

create or replace function _admin(p_token text) returns players
language plpgsql security definer set search_path = public, extensions as $$
declare p players;
begin
  p := _me(p_token);
  if not p.is_admin then raise exception 'Admin only.'; end if;
  return p;
end $$;

create or replace function _comp() returns competitions
language sql stable security definer set search_path = public, extensions as $$
  select * from competitions order by id desc limit 1
$$;

-- The pot is money actually received: entries ticked as Paid, plus any carried-over pot.
create or replace function _pot(p_comp int) returns numeric
language sql stable security definer set search_path = public, extensions as $$
  select c.carried_pot + c.entry_fee * (select count(*) from entries e where e.competition_id = c.id and e.paid and not e.free_entry)
    from competitions c where c.id = p_comp
$$;

-- Entry fees still to collect (entered but not ticked as Paid).
create or replace function _pot_due(p_comp int) returns numeric
language sql stable security definer set search_path = public, extensions as $$
  select c.entry_fee * (select count(*) from entries e where e.competition_id = c.id and not e.paid and not e.free_entry)
    from competitions c where c.id = p_comp
$$;

create or replace function _is_postponed(p_status text) returns boolean
language sql immutable as $$
  select coalesce(p_status, '') in ('PST','CANC','ABD')
$$;

-- Still in, going into round p_round?
create or replace function _alive(p_comp int, p_player uuid, p_round int) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from entries e
                  where e.competition_id = p_comp and e.player_id = p_player
                    and e.eliminated_round is null)
     and not exists (select 1 from picks pk join rounds r on r.id = pk.round_id
                      where r.competition_id = p_comp and pk.player_id = p_player
                        and r.number < p_round and pk.result = 'out')
$$;

-- Has the player already used this team (postponed picks don't count)?
create or replace function _team_used(p_comp int, p_player uuid, p_team int, p_except_round int)
returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from picks pk join rounds r on r.id = pk.round_id
                  where r.competition_id = p_comp and pk.player_id = p_player
                    and pk.team_id = p_team and pk.result <> 'postponed'
                    and r.id <> coalesce(p_except_round, -1))
$$;

-- Can this team be picked for this round? If no fixtures are loaded for the
-- round (manual mode) any team can be picked.
create or replace function _team_playable(p_round int, p_team int) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select case
    when not exists (select 1 from fixtures f where f.round_id = p_round) then true
    else exists (select 1 from fixtures f
                  where f.round_id = p_round
                    and p_team in (f.home_team_id, f.away_team_id)
                    and not _is_postponed(f.status))
  end
$$;

-- After a deadline passes: give anyone still in without a pick the first
-- team alphabetically that they haven't used and that has a game (rule 6).
create or replace function _process_deadlines(p_comp int) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare r rounds; e entries; v_team int;
begin
  if (select status from competitions where id = p_comp) <> 'active' then return; end if;
  for r in select * from rounds
            where competition_id = p_comp and not autopicked and deadline <= now()
            order by number for update loop
    -- Pay before you play: anyone still unpaid (and not saying they've paid) at a deadline
    -- is dropped if they have no picks yet, and is never auto-picked.
    delete from entries en
     where en.competition_id = p_comp and _must_pay(p_comp, en.player_id)
       and not exists (select 1 from picks pk join rounds rr on rr.id = pk.round_id
                        where rr.competition_id = p_comp and pk.player_id = en.player_id);
    for e in select * from entries where competition_id = p_comp loop
      if _alive(p_comp, e.player_id, r.number) and not _must_pay(p_comp, e.player_id)
         and not exists (select 1 from picks where round_id = r.id and player_id = e.player_id) then
        select t.id into v_team from teams t
         where not _team_used(p_comp, e.player_id, t.id, r.id)
           and _team_playable(r.id, t.id)
         order by lower(t.name) limit 1;
        if v_team is not null then
          insert into picks (round_id, player_id, team_id, auto)
          values (r.id, e.player_id, v_team, true)
          on conflict (round_id, player_id) do nothing;
        end if;
      end if;
    end loop;
    update rounds set autopicked = true where id = r.id;
    perform _apply_results(r.id);
  end loop;
end $$;

-- Work out pick results from the fixtures table (90-minute score only).
-- Picks the admin has set by hand are left alone.
create or replace function _apply_results(p_round int) returns int
language plpgsql security definer set search_path = public, extensions as $$
declare pk picks; f fixtures; v_res text; v_n int := 0;
begin
  for pk in select * from picks where round_id = p_round and not result_manual loop
    select * into f from fixtures
     where round_id = p_round and pk.team_id in (home_team_id, away_team_id)
     order by _is_postponed(status), kickoff limit 1;
    if not found then continue; end if;
    v_res := 'pending';
    if _is_postponed(f.status) then
      v_res := 'postponed';
    elsif f.status in ('FT','AET','PEN') and f.home_90 is not null and f.away_90 is not null then
      if (pk.team_id = f.home_team_id and f.home_90 > f.away_90)
         or (pk.team_id = f.away_team_id and f.away_90 > f.home_90) then
        v_res := 'won';
      else
        v_res := 'out';
      end if;
    end if;
    if v_res <> pk.result then
      update picks set result = v_res, updated_at = now() where id = pk.id;
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end $$;

create or replace function _fixture_text(p_round int, p_team int) returns text
language sql stable security definer set search_path = public, extensions as $$
  select f.home_name || ' ' ||
         case when f.home_90 is not null then f.home_90 || '-' || f.away_90 else 'v' end ||
         ' ' || f.away_name || ' (' || coalesce(f.status, '') || ')'
    from fixtures f
   where f.round_id = p_round and p_team in (f.home_team_id, f.away_team_id)
   order by _is_postponed(f.status), f.kickoff limit 1
$$;

-- The game a picked team played in that round, for the board's match details.
create or replace function _fixture_json(p_round int, p_team int) returns json
language sql stable security definer set search_path = public, extensions as $$
  select json_build_object('competition', f.competition, 'kickoff', f.kickoff, 'status', f.status,
           'is_home', f.home_team_id = p_team, 'home', f.home_name, 'away', f.away_name,
           'home_90', f.home_90, 'away_90', f.away_90, 'home_pos', f.home_pos, 'away_pos', f.away_pos,
           'home_form', f.home_form, 'away_form', f.away_form,
           'home_div', (select division from teams where id = f.home_team_id),
           'away_div', (select division from teams where id = f.away_team_id))
    from fixtures f
   where f.round_id = p_round and p_team in (f.home_team_id, f.away_team_id)
   order by _is_postponed(f.status), f.kickoff limit 1
$$;

-- Entered, not admin, and hasn't paid or said they've paid: the app shows the pay screen.
create or replace function _must_pay(p_comp int, p_player uuid) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from entries e join players p on p.id = e.player_id
                  where e.competition_id = p_comp and e.player_id = p_player
                    and not p.is_admin and not e.paid and not e.paid_claimed and not e.free_entry)
$$;

-- ---------------------------------------------------------------------
-- Player functions (called from the web app)
-- ---------------------------------------------------------------------

create or replace function login(p_name text, p_pin text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare p players; v_token text;
begin
  select * into p from players where lower(name) = lower(trim(p_name));
  if not found then
    return json_build_object('ok', false, 'error', 'Name or PIN not recognised.');
  end if;
  if p.locked_until is not null and p.locked_until > now() then
    return json_build_object('ok', false, 'error', 'Too many wrong PINs. Try again in 15 minutes.');
  end if;
  if p.pin_hash <> crypt(coalesce(p_pin, ''), p.pin_hash) then
    update players
       set failed_logins = case when failed_logins + 1 >= 5 then 0 else failed_logins + 1 end,
           locked_until  = case when failed_logins + 1 >= 5 then now() + interval '15 minutes' else locked_until end
     where id = p.id;
    return json_build_object('ok', false, 'error', 'Name or PIN not recognised.');
  end if;
  update players set failed_logins = 0, locked_until = null where id = p.id;
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into sessions (token, player_id, expires_at) values (v_token, p.id, now() + interval '120 days');
  delete from sessions where expires_at < now();
  return json_build_object('ok', true, 'token', v_token, 'name', p.name, 'is_admin', p.is_admin);
end $$;

create or replace function logout(p_token text) returns void
language sql security definer set search_path = public, extensions as $$
  delete from sessions where token = p_token
$$;

create or replace function get_state(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me players; c competitions; v_open rounds; v_has_fix boolean := false;
begin
  me := _me(p_token);
  c := _comp();
  if c.id is null then
    return json_build_object('me', json_build_object('id', me.id, 'name', me.name, 'is_admin', me.is_admin),
                             'competition', null, 'server_now', now());
  end if;
  perform _process_deadlines(c.id);

  select * into v_open from rounds
   where competition_id = c.id and deadline > now() and c.status = 'active'
   order by deadline limit 1;
  if v_open.id is not null then
    v_has_fix := exists (select 1 from fixtures where round_id = v_open.id);
  end if;

  return json_build_object(
    'server_now', now(),
    'me', json_build_object(
      'id', me.id, 'name', me.name, 'is_admin', me.is_admin,
      'entered', exists (select 1 from entries where competition_id = c.id and player_id = me.id),
      'paid', coalesce((select paid from entries where competition_id = c.id and player_id = me.id), false),
      'paid_claimed', coalesce((select paid_claimed from entries where competition_id = c.id and player_id = me.id), false),
      'free_entry', coalesce((select free_entry from entries where competition_id = c.id and player_id = me.id), false),
      'must_pay', _must_pay(c.id, me.id),
      'alive', case when v_open.id is not null then _alive(c.id, me.id, v_open.number)
                    else exists (select 1 from entries where competition_id = c.id and player_id = me.id
                                   and eliminated_round is null) end),
    'competition', json_build_object(
      'id', c.id, 'name', c.name, 'entry_fee', c.entry_fee, 'carried_pot', c.carried_pot,
      'pot', _pot(c.id), 'status', c.status, 'pay_link', c.pay_link,
      'winner', (select name from players where id = c.winner_id),
      'entrants', (select count(*) from entries where competition_id = c.id)),
    'open_round', case when v_open.id is null then null else json_build_object(
      'id', v_open.id, 'number', v_open.number, 'label', v_open.label,
      'deadline', v_open.deadline, 'window_start', v_open.window_start,
      'window_end', v_open.window_end, 'has_fixtures', v_has_fix) end,
    'my_pick', (select json_build_object('team_id', t.id, 'team', t.name, 'auto', pk.auto)
                  from picks pk join teams t on t.id = pk.team_id
                 where pk.round_id = v_open.id and pk.player_id = me.id),
    'rounds', coalesce((select json_agg(json_build_object(
        'id', r.id, 'number', r.number, 'label', r.label, 'deadline', r.deadline,
        'window_start', r.window_start, 'window_end', r.window_end,
        'revealed', r.deadline <= now(), 'confirmed', r.confirmed) order by r.number)
      from rounds r where r.competition_id = c.id), '[]'::json),
    'players', coalesce((select json_agg(x order by x.sort_alive desc, x.elim desc nulls first, lower(x.name))
      from (select pl.name, pl.id = me.id as is_me,
                   e.eliminated_round as elim,
                   (e.eliminated_round is null and not exists (
                      select 1 from picks pk join rounds r on r.id = pk.round_id
                       where r.competition_id = c.id and pk.player_id = pl.id
                         and pk.result = 'out' and r.deadline <= now())) as sort_alive,
                   (v_open.id is not null and exists (select 1 from picks where round_id = v_open.id and player_id = pl.id)) as picked_open,
                   coalesce((select json_agg(json_build_object(
                        'round', r.number, 'team', t.name, 'result', pk.result, 'auto', pk.auto,
                        'match', _fixture_json(r.id, pk.team_id)) order by r.number)
                      from picks pk join rounds r on r.id = pk.round_id join teams t on t.id = pk.team_id
                     where r.competition_id = c.id and pk.player_id = pl.id
                       and (r.deadline <= now() or pl.id = me.id)), '[]'::json) as picks
              from entries e join players pl on pl.id = e.player_id
             where e.competition_id = c.id) x), '[]'::json),
    'teams', coalesce((select json_agg(json_build_object(
        'id', t.id, 'name', t.name, 'division', t.division,
        'used_round', (select min(r.number) from picks pk join rounds r on r.id = pk.round_id
                        where r.competition_id = c.id and pk.player_id = me.id and pk.team_id = t.id
                          and pk.result <> 'postponed' and r.id <> coalesce(v_open.id, -1)),
        'playable', case when v_open.id is null then true else _team_playable(v_open.id, t.id) end,
        'fixture', case when v_has_fix then (
            select json_build_object(
              'opponent', case when f.home_team_id = t.id then f.away_name else f.home_name end,
              'home', f.home_team_id = t.id, 'kickoff', f.kickoff, 'competition', f.competition)
              from fixtures f
             where f.round_id = v_open.id and t.id in (f.home_team_id, f.away_team_id)
               and not _is_postponed(f.status)
             order by f.kickoff limit 1) end
      ) order by lower(t.name)) from teams t), '[]'::json)
  );
end $$;

create or replace function submit_pick(p_token text, p_team_id int) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me players; c competitions; v_open rounds;
begin
  me := _me(p_token);
  c := _comp();
  if c.id is null or c.status <> 'active' then raise exception 'The competition is not running.'; end if;
  perform _process_deadlines(c.id);
  select * into v_open from rounds
   where competition_id = c.id and deadline > now() order by deadline limit 1;
  if v_open.id is null then raise exception 'Picks are closed. The next round has not been set up yet.'; end if;
  if not _alive(c.id, me.id, v_open.number) then raise exception 'You are out of this competition.'; end if;
  if _must_pay(c.id, me.id) then raise exception 'Pay your entry first, then tap I''ve paid.'; end if;
  if not exists (select 1 from teams where id = p_team_id) then raise exception 'Unknown team.'; end if;
  if _team_used(c.id, me.id, p_team_id, v_open.id) then raise exception 'You have already used that team.'; end if;
  if not _team_playable(v_open.id, p_team_id) then
    raise exception 'That team has no game this round, or it has been postponed. Pick again.';
  end if;
  insert into picks (round_id, player_id, team_id, auto, result, result_manual, updated_at)
  values (v_open.id, me.id, p_team_id, false, 'pending', false, now())
  on conflict (round_id, player_id)
  do update set team_id = excluded.team_id, auto = false, result = 'pending',
                result_manual = false, updated_at = now();
  return get_state(p_token);
end $$;


-- ---------------------------------------------------------------------
-- Self sign-up and PIN changes
-- ---------------------------------------------------------------------

-- Join with the organiser's code. Open until the first pick deadline, and never
-- for a rollover competition (only the previous players can enter that).
create or replace function sign_up(p_name text, p_pin text, p_code text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; v_name text := trim(coalesce(p_name, '')); v_id uuid; v_token text;
begin
  c := _comp();
  if c.id is null or c.join_code is null or lower(trim(coalesce(p_code, ''))) <> lower(c.join_code) then
    return json_build_object('ok', false, 'error', 'Join code not recognised. Check the code in the WhatsApp group.');
  end if;
  if c.status <> 'active' or c.carried_pot > 0 then
    return json_build_object('ok', false, 'error', 'Sign-ups are closed for this competition. Speak to Lighty.');
  end if;
  if exists (select 1 from rounds where competition_id = c.id and deadline <= now()) then
    return json_build_object('ok', false, 'error', 'Sign-ups closed at the first pick deadline. Speak to Lighty.');
  end if;
  if length(v_name) < 2 or length(v_name) > 20 then
    return json_build_object('ok', false, 'error', 'Use a name between 2 and 20 characters.');
  end if;
  if coalesce(p_pin, '') !~ '^\d{4}$' then
    return json_build_object('ok', false, 'error', 'PIN must be 4 digits.');
  end if;
  if exists (select 1 from players where lower(name) = lower(v_name)) then
    return json_build_object('ok', false, 'error', 'That name is already taken. Add a surname initial, or log in if it''s you.');
  end if;
  insert into players (name, pin_hash) values (v_name, crypt(p_pin, gen_salt('bf'))) returning id into v_id;
  insert into entries (competition_id, player_id) values (c.id, v_id);
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into sessions (token, player_id, expires_at) values (v_token, v_id, now() + interval '120 days');
  return json_build_object('ok', true, 'token', v_token, 'name', v_name, 'is_admin', false);
end $$;

create or replace function change_pin(p_token text, p_old text, p_new text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me players;
begin
  me := _me(p_token);
  if me.pin_hash <> crypt(coalesce(p_old, ''), me.pin_hash) then
    update players
       set failed_logins = case when failed_logins + 1 >= 5 then 0 else failed_logins + 1 end,
           locked_until  = case when failed_logins + 1 >= 5 then now() + interval '15 minutes' else locked_until end
     where id = me.id;
    return json_build_object('ok', false, 'error', 'Current PIN is wrong.');
  end if;
  if coalesce(p_new, '') !~ '^\d{4}$' then return json_build_object('ok', false, 'error', 'New PIN must be 4 digits.'); end if;
  update players set pin_hash = crypt(p_new, gen_salt('bf')), failed_logins = 0, locked_until = null where id = me.id;
  delete from sessions where player_id = me.id and token <> p_token;
  return json_build_object('ok', true);
end $$;

create or replace function admin_set_join_code(p_token text, p_code text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare v text := nullif(upper(regexp_replace(coalesce(p_code, ''), '\s', '', 'g')), '');
begin
  perform _admin(p_token);
  if v is not null and length(v) < 5 then raise exception 'Use a join code of at least 5 characters.'; end if;
  update competitions set join_code = v where id = (_comp()).id;
end $$;

-- What the join screen needs to know (no login): is joining open?
create or replace function sign_up_status() returns json
language sql stable security definer set search_path = public, extensions as $$
  select json_build_object(
    'open', c.join_code is not null and c.status = 'active' and c.carried_pot = 0
            and not exists (select 1 from rounds where competition_id = c.id and deadline <= now()),
    'competition', c.name, 'entry_fee', c.entry_fee,
    'closes', (select min(deadline) from rounds where competition_id = c.id))
  from competitions c order by c.id desc limit 1
$$;


-- Player says they've paid. Lets them into the app; Lighty checks and ticks Paid.
create or replace function claim_paid(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me players; c competitions;
begin
  me := _me(p_token);
  c := _comp();
  update entries set paid_claimed = true where competition_id = c.id and player_id = me.id;
  return get_state(p_token);
end $$;

create or replace function admin_set_pay_link(p_token text, p_link text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare v text := nullif(trim(coalesce(p_link, '')), '');
begin
  perform _admin(p_token);
  if v is not null and v !~ '^https://' then raise exception 'The payment link should start with https://'; end if;
  update competitions set pay_link = v where id = (_comp()).id;
end $$;

-- ---------------------------------------------------------------------
-- Admin functions
-- ---------------------------------------------------------------------

create or replace function admin_state(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; prev competitions;
begin
  perform _admin(p_token);
  c := _comp();
  if c.id is not null then perform _process_deadlines(c.id); end if;
  select * into prev from competitions where id < coalesce(c.id, 0) order by id desc limit 1;
  return json_build_object(
    'competition', case when c.id is null then null else json_build_object(
       'id', c.id, 'name', c.name, 'entry_fee', c.entry_fee, 'carried_pot', c.carried_pot,
       'pot', _pot(c.id), 'pot_due', _pot_due(c.id), 'status', c.status, 'join_code', c.join_code, 'pay_link', c.pay_link,
       'signups_open', c.join_code is not null and c.status = 'active' and c.carried_pot = 0
            and not exists (select 1 from rounds where competition_id = c.id and deadline <= now()),
       'winner', (select name from players where id = c.winner_id)) end,
    'players', coalesce((select json_agg(json_build_object(
        'id', p.id, 'name', p.name, 'is_admin', p.is_admin,
        'entered', e.player_id is not null, 'paid', coalesce(e.paid, false),
        'paid_claimed', coalesce(e.paid_claimed, false),
        'free_entry', coalesce(e.free_entry, false),
        'eliminated_round', e.eliminated_round,
        'locked', p.locked_until is not null and p.locked_until > now()) order by lower(p.name))
      from players p left join entries e on e.player_id = p.id and e.competition_id = c.id), '[]'::json),
    'rounds', coalesce((select json_agg(json_build_object(
        'id', r.id, 'number', r.number, 'label', r.label, 'deadline', r.deadline,
        'window_start', r.window_start, 'window_end', r.window_end,
        'revealed', r.deadline <= now(), 'confirmed', r.confirmed,
        'fixtures', (select count(*) from fixtures f where f.round_id = r.id),
        'picks', coalesce((select json_agg(json_build_object(
            'id', pk.id, 'player_id', pk.player_id, 'player', pl.name,
            'team_id', case when r.deadline <= now() then pk.team_id end,
            'team', case when r.deadline <= now() then t.name end,
            'auto', pk.auto, 'result', pk.result, 'manual', pk.result_manual,
            'fixture', case when r.deadline <= now() then _fixture_text(r.id, pk.team_id) end)
            order by lower(pl.name))
          from picks pk join players pl on pl.id = pk.player_id join teams t on t.id = pk.team_id
         where pk.round_id = r.id), '[]'::json)) order by r.number)
      from rounds r where r.competition_id = c.id), '[]'::json),
    'teams', coalesce((select json_agg(json_build_object('id', t.id, 'name', t.name, 'division', t.division)
                         order by lower(t.name)) from teams t), '[]'::json),
    'previous', case when prev.id is null then null else json_build_object(
       'id', prev.id, 'name', prev.name, 'status', prev.status) end
  );
end $$;

create or replace function admin_save_player(p_token text, p_name text, p_pin text, p_enter boolean)
returns void
language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid; c competitions;
begin
  perform _admin(p_token);
  if coalesce(trim(p_name), '') = '' then raise exception 'Enter a name.'; end if;
  select id into v_id from players where lower(name) = lower(trim(p_name));
  if v_id is null then
    if p_pin !~ '^\d{4}$' then raise exception 'PIN must be 4 digits.'; end if;
    insert into players (name, pin_hash) values (trim(p_name), crypt(p_pin, gen_salt('bf')))
    returning id into v_id;
  elsif coalesce(p_pin, '') <> '' then
    if p_pin !~ '^\d{4}$' then raise exception 'PIN must be 4 digits.'; end if;
    update players set pin_hash = crypt(p_pin, gen_salt('bf')), failed_logins = 0, locked_until = null
     where id = v_id;
    delete from sessions where player_id = v_id;
  end if;
  c := _comp();
  if p_enter and c.id is not null then
    insert into entries (competition_id, player_id) values (c.id, v_id) on conflict do nothing;
  end if;
end $$;

create or replace function admin_set_entry(p_token text, p_player uuid, p_entered boolean, p_paid boolean)
returns void
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions;
begin
  perform _admin(p_token);
  c := _comp();
  if c.id is null then raise exception 'No competition yet.'; end if;
  if p_entered then
    insert into entries (competition_id, player_id, paid) values (c.id, p_player, coalesce(p_paid, false))
    on conflict (competition_id, player_id) do update
      set paid = coalesce(p_paid, entries.paid),
          paid_claimed = case when p_paid is false then false else entries.paid_claimed end;
  else
    delete from picks where player_id = p_player
       and round_id in (select id from rounds where competition_id = c.id);
    delete from entries where competition_id = c.id and player_id = p_player;
  end if;
end $$;

create or replace function admin_save_round(p_token text, p_round_id int, p_label text,
  p_window_start date, p_window_end date, p_deadline timestamptz) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; v_num int;
begin
  perform _admin(p_token);
  c := _comp();
  if c.id is null then raise exception 'No competition yet.'; end if;
  if p_window_end < p_window_start then raise exception 'The weekend end date is before the start date.'; end if;
  if p_round_id is null then
    select coalesce(max(number), 0) + 1 into v_num from rounds where competition_id = c.id;
    insert into rounds (competition_id, number, label, window_start, window_end, deadline)
    values (c.id, v_num, nullif(trim(p_label), ''), p_window_start, p_window_end, p_deadline);
  else
    update rounds set label = nullif(trim(p_label), ''), window_start = p_window_start,
           window_end = p_window_end, deadline = p_deadline,
           autopicked = case when p_deadline > now() then false else autopicked end
     where id = p_round_id and competition_id = c.id;
    if p_deadline > now() then
      delete from picks where round_id = p_round_id and auto;
    end if;
  end if;
end $$;

create or replace function admin_delete_round(p_token text, p_round_id int) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform _admin(p_token);
  if exists (select 1 from rounds where id = p_round_id and confirmed) then
    raise exception 'Reopen the round before deleting it.';
  end if;
  delete from rounds where id = p_round_id;
end $$;

create or replace function admin_set_pick(p_token text, p_round_id int, p_player uuid, p_team_id int)
returns void
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions;
begin
  perform _admin(p_token);
  c := _comp();
  if _team_used(c.id, p_player, p_team_id, p_round_id) then
    raise exception 'That player has already used that team.';
  end if;
  insert into picks (round_id, player_id, team_id, auto, result, result_manual)
  values (p_round_id, p_player, p_team_id, false, 'pending', false)
  on conflict (round_id, player_id)
  do update set team_id = excluded.team_id, auto = false, result = 'pending',
                result_manual = false, updated_at = now();
  perform _apply_results(p_round_id);
end $$;

create or replace function admin_set_result(p_token text, p_pick_id int, p_result text) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform _admin(p_token);
  if p_result not in ('pending','won','out','postponed') then raise exception 'Unknown result.'; end if;
  update picks set result = p_result, result_manual = (p_result <> 'pending'), updated_at = now()
   where id = p_pick_id;
  if p_result = 'pending' then
    perform _apply_results((select round_id from picks where id = p_pick_id));
  end if;
end $$;

create or replace function admin_apply_results(p_token text, p_round_id int) returns int
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform _admin(p_token);
  return _apply_results(p_round_id);
end $$;

-- Lock in a round: knock out losers, crown a winner or roll the pot over.
create or replace function _confirm_round(p_round_id int) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare r rounds; c competitions; v_alive uuid[]; v_out uuid[]; v_left uuid[]; v_outcome text := 'continue';
begin
  select * into r from rounds where id = p_round_id;
  select * into c from competitions where id = r.competition_id;
  if r.confirmed then raise exception 'Round already confirmed.'; end if;
  if r.deadline > now() then raise exception 'The deadline has not passed yet.'; end if;
  if exists (select 1 from rounds where competition_id = c.id and number < r.number and not confirmed) then
    raise exception 'Confirm the earlier rounds first.';
  end if;
  perform _process_deadlines(c.id);

  select array_agg(player_id) into v_alive from entries
   where competition_id = c.id and eliminated_round is null;
  if exists (select 1 from unnest(v_alive) a(pid)
              where not exists (select 1 from picks where round_id = r.id and player_id = a.pid
                                  and result <> 'pending')) then
    raise exception 'Some picks still have no result. Set them before confirming.';
  end if;

  select array_agg(player_id) into v_out from picks
   where round_id = r.id and result = 'out' and player_id = any(v_alive);
  v_out := coalesce(v_out, '{}');

  update entries set eliminated_round = r.number
   where competition_id = c.id and player_id = any(v_out);

  if cardinality(v_out) > 0 and cardinality(v_out) = cardinality(v_alive) then
    update competitions set status = 'rolled_over' where id = c.id;
    v_outcome := 'rolled_over';
  else
    select array_agg(player_id) into v_left from entries
     where competition_id = c.id and eliminated_round is null;
    if cardinality(v_left) = 1 then
      update competitions set status = 'won', winner_id = v_left[1] where id = c.id;
      v_outcome := 'won';
    end if;
  end if;
  update rounds set confirmed = true where id = r.id;
  return json_build_object('round', r.number, 'outcome', v_outcome, 'knocked_out', cardinality(v_out));
end $$;

create or replace function admin_confirm_round(p_token text, p_round_id int) returns json
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform _admin(p_token);
  return _confirm_round(p_round_id);
end $$;

-- Results feed: confirm every round whose deadline has passed and where every
-- remaining player's pick has a final result. Stops at the first round still waiting.
create or replace function sync_auto_confirm() returns json
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; r rounds; v_done json[] := '{}';
begin
  c := _comp();
  if c.id is null or c.status <> 'active' then return '[]'::json; end if;
  perform _process_deadlines(c.id);
  for r in select * from rounds where competition_id = c.id and not confirmed and deadline <= now() order by number loop
    exit when exists (
      select 1 from entries e
       where e.competition_id = c.id and e.eliminated_round is null
         and not exists (select 1 from picks pk where pk.round_id = r.id and pk.player_id = e.player_id
                           and pk.result <> 'pending'));
    v_done := v_done || _confirm_round(r.id);
    exit when (select status from competitions where id = c.id) <> 'active';
  end loop;
  return array_to_json(v_done);
end $$;

-- Results feed: what's needed to plan the next round.
create or replace function sync_round_state() returns json
language sql stable security definer set search_path = public, extensions as $$
  select json_build_object(
    'competition_id', c.id, 'status', c.status,
    'entrants', (select count(*) from entries where competition_id = c.id),
    'open_rounds', (select count(*) from rounds where competition_id = c.id and not confirmed),
    'last_window_end', (select max(window_end) from rounds where competition_id = c.id))
  from competitions c order by c.id desc limit 1
$$;

-- Results feed: add the next round, only if the competition is running and every round is confirmed.
create or replace function sync_create_round(p_label text, p_window_start date, p_window_end date, p_deadline timestamptz)
returns int
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; v_num int;
begin
  c := _comp();
  if c.id is null or c.status <> 'active' then return null; end if;
  if exists (select 1 from rounds where competition_id = c.id and not confirmed) then return null; end if;
  select coalesce(max(number), 0) + 1 into v_num from rounds where competition_id = c.id;
  insert into rounds (competition_id, number, label, window_start, window_end, deadline)
  values (c.id, v_num, p_label, p_window_start, p_window_end, p_deadline);
  return v_num;
end $$;

create or replace function admin_reopen_round(p_token text, p_round_id int) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare r rounds;
begin
  perform _admin(p_token);
  select * into r from rounds where id = p_round_id;
  if exists (select 1 from rounds where competition_id = r.competition_id and number > r.number and confirmed) then
    raise exception 'Reopen the later rounds first.';
  end if;
  update entries set eliminated_round = null
   where competition_id = r.competition_id and eliminated_round = r.number;
  update competitions set status = 'active', winner_id = null where id = r.competition_id;
  update rounds set confirmed = false where id = r.id;
end $$;

-- Start a new competition. After a rollover, only players from the rolled
-- competition can join and the old pot carries over (rule 14).
create or replace function admin_new_competition(p_token text, p_name text, p_entry_fee numeric,
  p_player_ids uuid[]) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare c competitions; v_carry numeric := 0; v_new int; v_ids uuid[];
begin
  perform _admin(p_token);
  c := _comp();
  if c.id is not null and c.status = 'active' then
    raise exception 'The current competition is still running.';
  end if;
  v_ids := coalesce(p_player_ids, '{}');
  if c.id is not null and c.status = 'rolled_over' then
    v_carry := _pot(c.id);
    select array_agg(id) into v_ids from unnest(v_ids) id
     where id in (select player_id from entries where competition_id = c.id);
  end if;
  insert into competitions (name, entry_fee, carried_pot, pay_link)
  values (coalesce(nullif(trim(p_name), ''), 'Last Man Standing'), coalesce(p_entry_fee, 20), v_carry, c.pay_link)
  returning id into v_new;
  -- Rollover: whoever went out in the final week gets in free (their money is already in the carried pot).
  insert into entries (competition_id, player_id, free_entry)
  select v_new, u.pid, coalesce(c.status = 'rolled_over', false) and exists (
           select 1 from entries pe where pe.competition_id = c.id and pe.player_id = u.pid
              and pe.eliminated_round = (select max(x.eliminated_round) from entries x where x.competition_id = c.id))
    from unnest(coalesce(v_ids, '{}')) as u(pid);
end $$;

-- ---------------------------------------------------------------------
-- Called by the results feed (GitHub Action) with the service key only
-- ---------------------------------------------------------------------

create or replace function sync_apply_results(p_round_id int) returns int
language sql security definer set search_path = public, extensions as $$
  select _apply_results(p_round_id)
$$;

-- Run once from the SQL editor to create the first admin (you).
create or replace function bootstrap_admin(p_name text, p_pin text) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid; c competitions;
begin
  if exists (select 1 from players where is_admin) then
    raise exception 'An admin already exists.';
  end if;
  if p_pin !~ '^\d{4}$' then raise exception 'PIN must be 4 digits.'; end if;
  insert into players (name, pin_hash, is_admin)
  values (trim(p_name), crypt(p_pin, gen_salt('bf')), true) returning id into v_id;
  c := _comp();
  if c.id is not null then
    insert into entries (competition_id, player_id) values (c.id, v_id) on conflict do nothing;
  end if;
  return 'Admin created: ' || trim(p_name);
end $$;

-- ---------------------------------------------------------------------
-- Permissions: the browser (anon key) can only call the app functions
-- ---------------------------------------------------------------------

revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function
  login(text, text), logout(text), get_state(text), submit_pick(text, int),
  sign_up(text, text, text), change_pin(text, text, text), sign_up_status(),
  admin_set_join_code(text, text), claim_paid(text), admin_set_pay_link(text, text),
  admin_state(text), admin_save_player(text, text, text, boolean),
  admin_set_entry(text, uuid, boolean, boolean),
  admin_save_round(text, int, text, date, date, timestamptz),
  admin_delete_round(text, int), admin_set_pick(text, int, uuid, int),
  admin_set_result(text, int, text), admin_apply_results(text, int),
  admin_confirm_round(text, int), admin_reopen_round(text, int),
  admin_new_competition(text, text, numeric, uuid[])
to anon, authenticated;

grant execute on function sync_apply_results(int), sync_auto_confirm(), sync_round_state(),
  sync_create_round(text, date, date, timestamptz) to service_role;

-- The results feed (service key) reads and writes these tables directly.
grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ---------------------------------------------------------------------
-- Starting data: 2026/27 clubs, the first competition and round 1
-- ---------------------------------------------------------------------

insert into teams (name, division) values
('Arsenal','Premier League'),('Aston Villa','Premier League'),('AFC Bournemouth','Premier League'),
('Brentford','Premier League'),('Brighton & Hove Albion','Premier League'),('Chelsea','Premier League'),
('Coventry City','Premier League'),('Crystal Palace','Premier League'),('Everton','Premier League'),
('Fulham','Premier League'),('Hull City','Premier League'),('Ipswich Town','Premier League'),
('Leeds United','Premier League'),('Liverpool','Premier League'),('Manchester City','Premier League'),
('Manchester United','Premier League'),('Newcastle United','Premier League'),('Nottingham Forest','Premier League'),
('Sunderland','Premier League'),('Tottenham Hotspur','Premier League'),
('Birmingham City','Championship'),('Blackburn Rovers','Championship'),('Bolton Wanderers','Championship'),
('Bristol City','Championship'),('Burnley','Championship'),('Cardiff City','Championship'),
('Charlton Athletic','Championship'),('Derby County','Championship'),('Lincoln City','Championship'),
('Middlesbrough','Championship'),('Millwall','Championship'),('Norwich City','Championship'),
('Portsmouth','Championship'),('Preston North End','Championship'),('Queens Park Rangers','Championship'),
('Sheffield United','Championship'),('Southampton','Championship'),('Stoke City','Championship'),
('Swansea City','Championship'),('Watford','Championship'),('West Bromwich Albion','Championship'),
('West Ham United','Championship'),('Wolverhampton Wanderers','Championship'),('Wrexham','Championship'),
('AFC Wimbledon','League One'),('Barnsley','League One'),('Blackpool','League One'),
('Bradford City','League One'),('Bromley','League One'),('Burton Albion','League One'),
('Cambridge United','League One'),('Doncaster Rovers','League One'),('Huddersfield Town','League One'),
('Leicester City','League One'),('Leyton Orient','League One'),('Luton Town','League One'),
('Mansfield Town','League One'),('Milton Keynes Dons','League One'),('Notts County','League One'),
('Oxford United','League One'),('Peterborough United','League One'),('Plymouth Argyle','League One'),
('Reading','League One'),('Sheffield Wednesday','League One'),('Stevenage','League One'),
('Stockport County','League One'),('Wigan Athletic','League One'),('Wycombe Wanderers','League One'),
('Accrington Stanley','League Two'),('Barnet','League Two'),('Bristol Rovers','League Two'),
('Cheltenham Town','League Two'),('Chesterfield','League Two'),('Colchester United','League Two'),
('Crawley Town','League Two'),('Crewe Alexandra','League Two'),('Exeter City','League Two'),
('Fleetwood Town','League Two'),('Gillingham','League Two'),('Grimsby Town','League Two'),
('Newport County','League Two'),('Northampton Town','League Two'),('Oldham Athletic','League Two'),
('Port Vale','League Two'),('Rochdale','League Two'),('Rotherham United','League Two'),
('Salford City','League Two'),('Shrewsbury Town','League Two'),('Swindon Town','League Two'),
('Tranmere Rovers','League Two'),('Walsall','League Two'),('York City','League Two');

insert into competitions (name, entry_fee, pay_link) values ('Last Man Standing 2026/27', 20, 'https://monzo.me/matthewlightfoot1');

insert into rounds (competition_id, number, label, window_start, window_end, deadline)
values (1, 1, 'Boxing Day', '2026-12-26', '2026-12-28', '2026-12-25 18:00:00+00');
