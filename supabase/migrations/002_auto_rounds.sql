-- Adds automatic round confirmation and next-round creation. Safe to run more than once.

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


revoke execute on function _confirm_round(int), sync_auto_confirm(), sync_round_state(),
  sync_create_round(text, date, date, timestamptz) from public, anon, authenticated;
grant execute on function admin_confirm_round(text, int) to anon, authenticated;
grant execute on function sync_auto_confirm(), sync_round_state(),
  sync_create_round(text, date, date, timestamptz) to service_role;
