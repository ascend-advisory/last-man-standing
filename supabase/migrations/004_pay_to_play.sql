-- Adds the pay-to-play screen: Monzo payment link and "I've paid". Safe to run more than once.

alter table competitions add column if not exists pay_link text;
alter table entries add column if not exists paid_claimed boolean not null default false;
update competitions set pay_link = 'https://monzo.me/matthewlightfoot1' where pay_link is null;

create or replace function _must_pay(p_comp int, p_player uuid) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from entries e join players p on p.id = e.player_id
                  where e.competition_id = p_comp and e.player_id = p_player
                    and not p.is_admin and not e.paid and not e.paid_claimed)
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
                        'round', r.number, 'team', t.name, 'result', pk.result, 'auto', pk.auto) order by r.number)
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
       'pot', _pot(c.id), 'status', c.status, 'join_code', c.join_code, 'pay_link', c.pay_link,
       'signups_open', c.join_code is not null and c.status = 'active' and c.carried_pot = 0
            and not exists (select 1 from rounds where competition_id = c.id and deadline <= now()),
       'winner', (select name from players where id = c.winner_id)) end,
    'players', coalesce((select json_agg(json_build_object(
        'id', p.id, 'name', p.name, 'is_admin', p.is_admin,
        'entered', e.player_id is not null, 'paid', coalesce(e.paid, false),
        'paid_claimed', coalesce(e.paid_claimed, false),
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
  insert into entries (competition_id, player_id)
  select v_new, id from unnest(coalesce(v_ids, '{}')) id;
end $$;

revoke execute on function _must_pay(int, uuid) from public, anon, authenticated;
revoke execute on function claim_paid(text), admin_set_pay_link(text, text) from public;
grant execute on function claim_paid(text), admin_set_pay_link(text, text) to anon, authenticated;
