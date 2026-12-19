-- Pay before you play: unpaid players are dropped at the deadline and never auto-picked. Safe to run more than once.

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

revoke execute on function _process_deadlines(int) from public, anon, authenticated;
