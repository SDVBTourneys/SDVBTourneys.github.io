-- Placeholder test data: 1 tournament, 20 pop-culture duos in 4 pools, and the
-- 40 pool games (each pool on its own court, 10 games in a fixed order where
-- nobody plays back-to-back).
--
-- Run this once in the Supabase SQL editor. It is NOT a migration, so it never
-- runs automatically, and it does nothing if "Test Tournament" already exists.
-- To start over: delete from public.tournaments where name = 'Test Tournament';

do $$
declare
  t uuid;
begin
  if exists (select 1 from public.tournaments where name = 'Test Tournament') then
    raise notice 'Test Tournament already exists; nothing to do.';
    return;
  end if;

  update public.tournaments set is_current = false where is_current;

  insert into public.tournaments (name, status, is_current)
  values ('Test Tournament', 'pool_play', true)
  returning id into t;

  insert into public.teams (tournament_id, name, pool, slot)
  select t, v.name, v.pool, v.slot
    from (values
      ('Ross & Rachel',     'A', 1), ('Jim & Pam',         'A', 2), ('Homer & Marge',  'A', 3),
      ('Jack & Rose',       'A', 4), ('Noah & Allie',      'A', 5),
      ('Shrek & Fiona',     'B', 1), ('Aladdin & Jasmine', 'B', 2), ('Barbie & Ken',   'B', 3),
      ('Mickey & Minnie',   'B', 4), ('Fred & Wilma',      'B', 5),
      ('Mulder & Scully',   'C', 1), ('Carrie & Big',      'C', 2), ('Leslie & Ben',   'C', 3),
      ('Peter & Lois',      'C', 4), ('Bella & Edward',    'C', 5),
      ('Danny & Sandy',     'D', 1), ('Bonnie & Clyde',    'D', 2), ('Beyoncé & Jay-Z','D', 3),
      ('Johnny & June',     'D', 4), ('Sonny & Cher',      'D', 5)
    ) as v (name, pool, slot);

  insert into public.matches (tournament_id, stage, pool, game_number, court, team_a, team_b)
  select t, 'pool', p.pool, o.game_number, p.court, ta.id, tb.id
    from (values ('A', 1), ('B', 2), ('C', 3), ('D', 4)) as p (pool, court)
    cross join (values
      (1, 1, 2), (2, 3, 4), (3, 1, 5), (4, 2, 3), (5, 4, 5),
      (6, 1, 3), (7, 2, 4), (8, 3, 5), (9, 1, 4), (10, 2, 5)
    ) as o (game_number, slot_a, slot_b)
    join public.teams ta on ta.tournament_id = t and ta.pool = p.pool and ta.slot = o.slot_a
    join public.teams tb on tb.tournament_id = t and tb.pool = p.pool and tb.slot = o.slot_b;
end $$;
