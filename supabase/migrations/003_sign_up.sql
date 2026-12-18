-- Adds self sign-up with a join code, and players changing their own PIN. Safe to run more than once.

alter table competitions add column if not exists join_code text;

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
       'pot', _pot(c.id), 'status', c.status, 'join_code', c.join_code,
       'signups_open', c.join_code is not null and c.status = 'active' and c.carried_pot = 0
            and not exists (select 1 from rounds where competition_id = c.id and deadline <= now()),
       'winner', (select name from players where id = c.winner_id)) end,
    'players', coalesce((select json_agg(json_build_object(
        'id', p.id, 'name', p.name, 'is_admin', p.is_admin,
        'entered', e.player_id is not null, 'paid', coalesce(e.paid, false),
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

revoke execute on function sign_up(text, text, text), change_pin(text, text, text), sign_up_status(),
  admin_set_join_code(text, text), admin_state(text) from public;
grant execute on function sign_up(text, text, text), change_pin(text, text, text), sign_up_status(),
  admin_set_join_code(text, text), admin_state(text) to anon, authenticated;
