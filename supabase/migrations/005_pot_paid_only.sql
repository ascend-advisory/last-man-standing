-- The pot counts only entries ticked as Paid. Safe to run more than once.

create or replace function _pot(p_comp int) returns numeric
language sql stable security definer set search_path = public, extensions as $$
  select c.carried_pot + c.entry_fee * (select count(*) from entries e where e.competition_id = c.id and e.paid)
    from competitions c where c.id = p_comp
$$;

create or replace function _pot_due(p_comp int) returns numeric
language sql stable security definer set search_path = public, extensions as $$
  select c.entry_fee * (select count(*) from entries e where e.competition_id = c.id and not e.paid)
    from competitions c where c.id = p_comp
$$;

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

revoke execute on function _pot(int), _pot_due(int) from public, anon, authenticated;
grant execute on function admin_state(text) to anon, authenticated;
