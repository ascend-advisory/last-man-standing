-- Board match details: league position and last-five form going into each game. Safe to run more than once.

alter table fixtures add column if not exists home_pos smallint, add column if not exists away_pos smallint,
  add column if not exists home_form text, add column if not exists away_form text;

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

revoke execute on function _fixture_json(int, int) from public, anon, authenticated;
grant execute on function get_state(text) to anon, authenticated;
