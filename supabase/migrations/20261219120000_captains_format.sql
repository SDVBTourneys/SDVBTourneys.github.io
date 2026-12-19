-- A third tournament format: "Draw & Captains", 16 players.
--
-- Part 1, doubles: the host enters 16 players and the host page draws them
-- at random into 8 teams of two, in two pools of 4 (6 games a pool, 3 a
-- team). Then all 8 teams play one single-elimination bracket, seeded across
-- pools: A1 v B4, B2 v A3, B1 v A4, A2 v B3.
--
-- Part 2, 4s: the 4 players in the doubles final become captains. The host
-- enters the pick order agreed in person (1-4), then records a snake draft
-- (1-2-3-4, 4-3-2-1, 1-2-3-4) of the other 12 players into 4 teams of four.
-- The 4s bracket is the two doubles champions against each other, the two
-- runners-up against each other, then the final. As with the other brackets,
-- who plays whom is worked out by the site, not stored.
--
-- Doubles teams are ordinary teams rows (pool A or B, slots 1-4). 4s teams
-- are teams rows with fours = true and no pool. Players are a new table.

alter table public.tournaments drop constraint tournaments_format_check;
alter table public.tournaments
  add constraint tournaments_format_check check (format in ('pools', 'swiss', 'captains'));

alter table public.teams
  add column fours boolean not null default false;
alter table public.teams
  add constraint teams_fours_no_pool check (not fours or pool is null);

create table public.players (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  name text not null check (length(trim(name)) > 0 and length(name) <= 40),
  -- The doubles team (part 1) and the 4s team (part 2).
  team_id uuid references public.teams (id) on delete set null,
  four_team_id uuid references public.teams (id) on delete set null,
  -- Captains only: the pick order agreed in person.
  captain_pick smallint check (captain_pick between 1 and 4),
  -- Drafted players only: overall pick number in the draft.
  draft_pick smallint check (draft_pick between 1 and 12),
  created_at timestamptz not null default now(),
  unique (tournament_id, name),
  check (captain_pick is null or draft_pick is null)
);

create index players_tournament on public.players (tournament_id);
create unique index players_captain_pick
  on public.players (tournament_id, captain_pick) where captain_pick is not null;
create unique index players_draft_pick
  on public.players (tournament_id, draft_pick) where draft_pick is not null;

alter table public.players enable row level security;

revoke all on public.players from anon, authenticated;
grant select on public.players to anon, authenticated;
-- The host adds, renames and removes players directly; the draw and the
-- draft go through the functions below.
grant insert (tournament_id, name), update (name), delete on public.players to authenticated;

create policy "anyone can read players" on public.players
  for select to anon, authenticated using (true);
create policy "admin manages players" on public.players
  for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

create trigger players_bump_data_version
  after insert or update or delete on public.players
  for each row execute function public.bump_data_version();

-- 4s bracket games: stage 'fours' (C-SF-1, C-SF-2, C-F).
alter table public.matches drop constraint matches_stage_check;
alter table public.matches
  add constraint matches_stage_check check (stage in ('pool', 'swiss', 'winners', 'losers', 'fours'));

alter table public.matches drop constraint matches_shape;
alter table public.matches add constraint matches_shape check (
  (stage = 'pool'
    and pool is not null and game_number is not null
    and team_a is not null and team_b is not null and team_a <> team_b
    and bracket_game is null and swiss_round is null)
  or
  (stage = 'swiss'
    and pool is null and swiss_round is not null and game_number is not null
    and team_a is not null and team_b is not null and team_a <> team_b
    and bracket_game is null)
  or
  (stage in ('winners', 'losers', 'fours') and bracket_game is not null and pool is null and swiss_round is null)
);

-- ---------------------------------------------------------------------------
-- Part 1: partners
-- ---------------------------------------------------------------------------

-- Set the doubles teams in one go: used for the random draw, a re-draw and a
-- swap (the host page sends the whole layout each time). Replaces any
-- doubles teams there were. Refused once pool games exist.
-- p_pairs: [{ "pool": "A", "slot": 1, "players": [uuid, uuid] }, ...] x 8
create or replace function public.set_partners(p_tournament_id uuid, p_pairs jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments%rowtype;
  v_pair jsonb;
  v_p1 public.players%rowtype;
  v_p2 public.players%rowtype;
  v_team uuid;
  v_seen uuid[] := '{}';
  v_slots text[] := '{}';
  v_pool text;
  v_slot smallint;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if v_t.format <> 'captains' then
    raise exception 'partners are only drawn in the Draw & Captains format';
  end if;
  if exists (select 1 from public.matches where tournament_id = p_tournament_id) then
    raise exception 'the schedule is already made; delete it to change partners';
  end if;
  if (select count(*) from public.players where tournament_id = p_tournament_id) <> 16 then
    raise exception 'the draw needs exactly 16 players';
  end if;
  if jsonb_typeof(p_pairs) <> 'array' or jsonb_array_length(p_pairs) <> 8 then
    raise exception 'the draw needs 8 pairs';
  end if;

  update public.players set team_id = null where tournament_id = p_tournament_id;
  delete from public.teams where tournament_id = p_tournament_id and not fours;

  for v_pair in select * from jsonb_array_elements(p_pairs) loop
    v_pool := v_pair ->> 'pool';
    v_slot := (v_pair ->> 'slot')::smallint;
    if v_pool not in ('A', 'B') or v_slot not between 1 and 4 then
      raise exception 'each pair needs pool A or B and slot 1-4';
    end if;
    if (v_pool || v_slot) = any (v_slots) then
      raise exception 'two pairs have the same pool and slot';
    end if;
    v_slots := v_slots || (v_pool || v_slot);

    select * into v_p1 from public.players
     where id = (v_pair -> 'players' ->> 0)::uuid and tournament_id = p_tournament_id;
    select * into v_p2 from public.players
     where id = (v_pair -> 'players' ->> 1)::uuid and tournament_id = p_tournament_id;
    if v_p1.id is null or v_p2.id is null or v_p1.id = v_p2.id then
      raise exception 'each pair needs two different players from this tournament';
    end if;
    if v_p1.id = any (v_seen) or v_p2.id = any (v_seen) then
      raise exception 'a player is in two pairs';
    end if;
    v_seen := v_seen || v_p1.id || v_p2.id;

    insert into public.teams (tournament_id, name, players, pool, slot)
    values (p_tournament_id, v_p1.name || ' & ' || v_p2.name, v_p1.name || ' & ' || v_p2.name, v_pool, v_slot)
    returning id into v_team;
    update public.players set team_id = v_team where id in (v_p1.id, v_p2.id);
  end loop;
end;
$$;

-- Freeze the opening stage and create the bracket games.
-- Pools: 18 games (11 winners, 7 losers). Swiss: 14 games (7 and 7), once
-- every Swiss game has a score and 8 teams have 3 wins and 8 have 3 losses.
-- Draw & Captains: 7 games, one 8-team bracket.
-- Who plays whom is worked out by the site from standings and results.
create or replace function public.finalize_pools(p_tournament_id uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_t public.tournaments%rowtype;
  v_unscored integer;
  v_total integer;
  v_up integer;
  v_down integer;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if v_t.pools_finalized then
    raise exception 'the opening stage is already finalized';
  end if;

  if v_t.format = 'swiss' then
    select count(*), count(*) filter (where score_a is null)
      into v_total, v_unscored
      from public.matches
     where tournament_id = p_tournament_id and stage = 'swiss';
    if v_total = 0 then
      raise exception 'there are no Swiss games yet';
    end if;
    if v_unscored > 0 then
      raise exception '% of % Swiss games still have no score', v_unscored, v_total;
    end if;

    with g as (
      select team_a as team, (score_a > score_b)::int as w, (score_a < score_b)::int as l
        from public.matches where tournament_id = p_tournament_id and stage = 'swiss'
      union all
      select team_b, (score_b > score_a)::int, (score_b < score_a)::int
        from public.matches where tournament_id = p_tournament_id and stage = 'swiss'
    ), s as (
      select team, sum(w) as w, sum(l) as l from g group by team
    )
    select count(*) filter (where w >= 3), count(*) filter (where l >= 3)
      into v_up, v_down
      from s;
    if v_up <> 8 or v_down <> 8 then
      raise exception 'the Swiss rounds are not finished: % teams have 3 wins and % have 3 losses (8 and 8 are needed)', v_up, v_down;
    end if;

    insert into public.matches (tournament_id, stage, bracket_game, feeds_into)
    select p_tournament_id, b.stage, b.bracket_game, b.feeds_into
      from (values
        ('W-QF-1', 'winners', 'W-SF-1'),
        ('W-QF-2', 'winners', 'W-SF-1'),
        ('W-QF-3', 'winners', 'W-SF-2'),
        ('W-QF-4', 'winners', 'W-SF-2'),
        ('W-SF-1', 'winners', 'W-F'),
        ('W-SF-2', 'winners', 'W-F'),
        ('W-F', 'winners', null),
        ('L-QF-1', 'losers', 'L-SF-1'),
        ('L-QF-2', 'losers', 'L-SF-1'),
        ('L-QF-3', 'losers', 'L-SF-2'),
        ('L-QF-4', 'losers', 'L-SF-2'),
        ('L-SF-1', 'losers', 'L-F'),
        ('L-SF-2', 'losers', 'L-F'),
        ('L-F', 'losers', null)
      ) as b (bracket_game, stage, feeds_into);
  elsif v_t.format = 'captains' then
    select count(*), count(*) filter (where score_a is null)
      into v_total, v_unscored
      from public.matches
     where tournament_id = p_tournament_id and stage = 'pool';
    if v_total = 0 then
      raise exception 'there are no pool games yet';
    end if;
    if v_unscored > 0 then
      raise exception '% of % pool games still have no score', v_unscored, v_total;
    end if;

    insert into public.matches (tournament_id, stage, bracket_game, feeds_into)
    select p_tournament_id, b.stage, b.bracket_game, b.feeds_into
      from (values
        ('W-QF-1', 'winners', 'W-SF-1'),
        ('W-QF-2', 'winners', 'W-SF-1'),
        ('W-QF-3', 'winners', 'W-SF-2'),
        ('W-QF-4', 'winners', 'W-SF-2'),
        ('W-SF-1', 'winners', 'W-F'),
        ('W-SF-2', 'winners', 'W-F'),
        ('W-F', 'winners', null)
      ) as b (bracket_game, stage, feeds_into);
  else
    select count(*), count(*) filter (where score_a is null)
      into v_total, v_unscored
      from public.matches
     where tournament_id = p_tournament_id and stage = 'pool';
    if v_total = 0 then
      raise exception 'there are no pool games yet';
    end if;
    if v_unscored > 0 then
      raise exception '% of % pool games still have no score', v_unscored, v_total;
    end if;

    insert into public.matches (tournament_id, stage, bracket_game, feeds_into)
    select p_tournament_id, b.stage, b.bracket_game, b.feeds_into
      from (values
        ('W-R1-1', 'winners', 'W-QF-2'),
        ('W-R1-2', 'winners', 'W-QF-4'),
        ('W-R1-3', 'winners', 'W-QF-3'),
        ('W-R1-4', 'winners', 'W-QF-1'),
        ('W-QF-1', 'winners', 'W-SF-1'),
        ('W-QF-2', 'winners', 'W-SF-1'),
        ('W-QF-3', 'winners', 'W-SF-2'),
        ('W-QF-4', 'winners', 'W-SF-2'),
        ('W-SF-1', 'winners', 'W-F'),
        ('W-SF-2', 'winners', 'W-F'),
        ('W-F', 'winners', null),
        ('L-QF-1', 'losers', 'L-SF-1'),
        ('L-QF-2', 'losers', 'L-SF-1'),
        ('L-QF-3', 'losers', 'L-SF-2'),
        ('L-QF-4', 'losers', 'L-SF-2'),
        ('L-SF-1', 'losers', 'L-F'),
        ('L-SF-2', 'losers', 'L-F'),
        ('L-F', 'losers', null)
      ) as b (bracket_game, stage, feeds_into);
  end if;

  update public.tournaments
     set pools_finalized = true, status = 'playoffs'
   where id = p_tournament_id;
end;
$$;

-- Undo finalize_pools: removes only the bracket games (never pool or Swiss
-- games). Refuses if any bracket game has a score, unless forced, and always
-- refuses while a 4s draft exists (reset the draft first).
create or replace function public.reopen_pools(p_tournament_id uuid, p_force boolean default false)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  perform 1 from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;

  if exists (select 1 from public.players where tournament_id = p_tournament_id and captain_pick is not null) then
    raise exception 'the 4s draft has started; reset the draft first';
  end if;

  if not p_force and exists (
    select 1 from public.matches
     where tournament_id = p_tournament_id and stage in ('winners', 'losers') and score_a is not null
  ) then
    raise exception 'bracket games have already been scored; pass p_force to reopen anyway';
  end if;

  delete from public.matches where tournament_id = p_tournament_id and stage in ('winners', 'losers');
  update public.tournaments
     set pools_finalized = false, status = 'pool_play'
   where id = p_tournament_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Part 2: the 4s draft
-- ---------------------------------------------------------------------------

-- Start the draft. p_captains: the 4 doubles finalists' player ids, in pick
-- order (first = pick 1). Creates the four 4s teams, named after captains.
-- The site checks that these are the finalists; here we check the shape.
create or replace function public.start_draft(p_tournament_id uuid, p_captains uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments%rowtype;
  v_p public.players%rowtype;
  v_team uuid;
  i integer;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if v_t.format <> 'captains' then
    raise exception 'the draft is only in the Draw & Captains format';
  end if;
  if not exists (
    select 1 from public.matches
     where tournament_id = p_tournament_id and bracket_game = 'W-F' and score_a is not null
  ) then
    raise exception 'the doubles final has no score yet';
  end if;
  if exists (select 1 from public.players where tournament_id = p_tournament_id and captain_pick is not null) then
    raise exception 'the draft has already started';
  end if;
  if coalesce(array_length(p_captains, 1), 0) <> 4
     or (select count(distinct c) from unnest(p_captains) c) <> 4 then
    raise exception 'the draft needs 4 different captains';
  end if;

  for i in 1..4 loop
    select * into v_p from public.players
     where id = p_captains[i] and tournament_id = p_tournament_id;
    if v_p.id is null then
      raise exception 'a captain is not a player in this tournament';
    end if;
    insert into public.teams (tournament_id, name, players, fours)
    values (p_tournament_id, 'Team ' || v_p.name, v_p.name, true)
    returning id into v_team;
    update public.players
       set captain_pick = i, four_team_id = v_team, draft_pick = null
     where id = v_p.id;
  end loop;
end;
$$;

-- Record the next pick. Whose turn it is follows from the number of picks so
-- far (snake: 1-2-3-4, 4-3-2-1, 1-2-3-4). The 12th pick creates the 4s
-- bracket games.
create or replace function public.draft_pick(p_tournament_id uuid, p_player uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
  v_slot integer;
  v_team uuid;
  v_p public.players%rowtype;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  perform 1 from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if (select count(*) from public.players where tournament_id = p_tournament_id and captain_pick is not null) <> 4 then
    raise exception 'the draft has not started';
  end if;

  select count(*) into v_n from public.players
   where tournament_id = p_tournament_id and draft_pick is not null;
  if v_n >= 12 then
    raise exception 'the draft is complete';
  end if;

  select * into v_p from public.players where id = p_player and tournament_id = p_tournament_id;
  if v_p.id is null then
    raise exception 'that player is not in this tournament';
  end if;
  if v_p.four_team_id is not null then
    raise exception '% is already on a 4s team', v_p.name;
  end if;

  v_slot := case when (v_n / 4) % 2 = 0 then v_n % 4 + 1 else 4 - v_n % 4 end;
  select four_team_id into v_team from public.players
   where tournament_id = p_tournament_id and captain_pick = v_slot;

  update public.players set four_team_id = v_team, draft_pick = v_n + 1 where id = v_p.id;
  update public.teams
     set players = (select string_agg(name, ' · ' order by coalesce(draft_pick, 0)) from public.players where four_team_id = v_team)
   where id = v_team;

  if v_n + 1 = 12 then
    insert into public.matches (tournament_id, stage, bracket_game, feeds_into)
    select p_tournament_id, 'fours', b.bracket_game, b.feeds_into
      from (values
        ('C-SF-1', 'C-F'),
        ('C-SF-2', 'C-F'),
        ('C-F', null)
      ) as b (bracket_game, feeds_into);
  end if;
end;
$$;

-- Take back the last pick. Refused once a 4s game has a score.
create or replace function public.draft_undo(p_tournament_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p public.players%rowtype;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  perform 1 from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if exists (select 1 from public.matches where tournament_id = p_tournament_id and stage = 'fours' and score_a is not null) then
    raise exception 'a 4s game has a score; clear it first';
  end if;

  select * into v_p from public.players
   where tournament_id = p_tournament_id and draft_pick is not null
   order by draft_pick desc limit 1;
  if v_p.id is null then
    raise exception 'there are no picks to undo';
  end if;

  delete from public.matches where tournament_id = p_tournament_id and stage = 'fours';
  update public.players set four_team_id = null, draft_pick = null where id = v_p.id;
  update public.teams
     set players = (select string_agg(name, ' · ' order by coalesce(draft_pick, 0)) from public.players where four_team_id = teams.id)
   where id = v_p.four_team_id;
end;
$$;

-- Throw the draft away: captains, picks, 4s teams and 4s games. Refused once
-- a 4s game has a score.
create or replace function public.reset_draft(p_tournament_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  perform 1 from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if exists (select 1 from public.matches where tournament_id = p_tournament_id and stage = 'fours' and score_a is not null) then
    raise exception 'a 4s game has a score; clear it first';
  end if;

  delete from public.matches where tournament_id = p_tournament_id and stage = 'fours';
  update public.players
     set four_team_id = null, captain_pick = null, draft_pick = null
   where tournament_id = p_tournament_id;
  delete from public.teams where tournament_id = p_tournament_id and fours;
end;
$$;

revoke all on function public.set_partners(uuid, jsonb) from public;
revoke all on function public.start_draft(uuid, uuid[]) from public;
revoke all on function public.draft_pick(uuid, uuid) from public;
revoke all on function public.draft_undo(uuid) from public;
revoke all on function public.reset_draft(uuid) from public;
grant execute on function public.set_partners(uuid, jsonb) to authenticated;
grant execute on function public.start_draft(uuid, uuid[]) to authenticated;
grant execute on function public.draft_pick(uuid, uuid) to authenticated;
grant execute on function public.draft_undo(uuid) to authenticated;
grant execute on function public.reset_draft(uuid) to authenticated;
