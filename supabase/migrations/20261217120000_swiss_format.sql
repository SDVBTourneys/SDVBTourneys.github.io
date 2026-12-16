-- A second tournament format: 16-team Swiss.
--
-- Swiss games are stored as matches with stage 'swiss' and a round number.
-- The host page draws each round (round 1 at random, later rounds by record
-- and Buchholz) and inserts its games, as it already does for pool games.
-- A team that reaches 3 wins goes to the winners bracket and one that
-- reaches 3 losses to the losers bracket: 8 teams each, single elimination.
--
-- tournaments.pools_finalized and the 'pool_play' status are reused for the
-- Swiss stage, so the hub's live updates and score locks work unchanged.

alter table public.tournaments
  add column format text not null default 'pools'
  check (format in ('pools', 'swiss'));

alter table public.matches
  add column swiss_round smallint check (swiss_round between 1 and 9);

alter table public.matches drop constraint matches_stage_check;
alter table public.matches
  add constraint matches_stage_check check (stage in ('pool', 'swiss', 'winners', 'losers'));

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
  (stage in ('winners', 'losers') and bracket_game is not null and pool is null and swiss_round is null)
);

create unique index matches_swiss_game
  on public.matches (tournament_id, game_number) where stage = 'swiss';

grant insert (swiss_round) on public.matches to authenticated;

-- Players: a Swiss score is closed once the Swiss stage is finalized or a
-- later round has been drawn (the pairings were made from it). Otherwise the
-- same checks as before.
create or replace function public.submit_score(
  p_match_id uuid,
  p_score_a integer,
  p_score_b integer,
  p_event_code text,
  p_forfeit boolean default false,
  p_entered_by text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_tid uuid;
  v_t public.tournaments%rowtype;
  v_m public.matches%rowtype;
  v_hash text;
  v_ip text;
  v_headers text;
  v_fails integer;
  v_had_score boolean;
  v_who text;
  v_code text;
begin
  -- Failed-code throttle, per caller address. Failures are recorded and the
  -- function RETURNS (not raises) so the record is not rolled back.
  v_headers := nullif(current_setting('request.headers', true), '');
  v_ip := coalesce(
    nullif(trim(split_part(coalesce((v_headers::json) ->> 'x-forwarded-for', ''), ',', 1)), ''),
    'unknown'
  );
  select count(*) into v_fails
    from public.entry_attempts
   where ip = v_ip and at > now() - interval '10 minutes';
  if v_fails >= 10 then
    return public._fail('too_many_attempts', 'Too many wrong codes. Try again in a few minutes.');
  end if;

  select tournament_id into v_tid from public.matches where id = p_match_id;
  if v_tid is null then
    return public._fail('match_not_found', 'That game was not found.');
  end if;

  select * into v_t from public.tournaments where id = v_tid;
  select event_code_hash into v_hash from public.tournament_secrets where tournament_id = v_tid;
  if v_hash is null then
    return public._fail('no_event_code', 'Score entry is not open yet.');
  end if;

  v_code := upper(trim(coalesce(p_event_code, '')));
  if v_code = '' or extensions.crypt(v_code, v_hash) <> v_hash then
    insert into public.entry_attempts (ip) values (v_ip);
    delete from public.entry_attempts where at < now() - interval '1 day';
    return public._fail('bad_code', 'That event code is not right.');
  end if;

  if v_t.locked or not v_t.entry_open then
    return public._fail('entry_closed', 'Score entry is closed for this tournament.');
  end if;

  -- Lock the game while we check and change it.
  select * into v_m from public.matches where id = p_match_id for update;

  if v_m.stage = 'pool' then
    if v_t.pools_finalized then
      return public._fail('pools_finalized', 'Pool play is finalized. Ask the host to change a pool score.');
    end if;
  elsif v_m.stage = 'swiss' then
    if v_t.pools_finalized then
      return public._fail('pools_finalized', 'The Swiss rounds are finalized. Ask the host to change this score.');
    end if;
    if exists (
      select 1 from public.matches n
       where n.tournament_id = v_m.tournament_id
         and n.stage = 'swiss'
         and n.swiss_round > v_m.swiss_round
    ) then
      return public._fail('round_closed', 'The next round has been drawn. Ask the host to change this score.');
    end if;
  else
    if exists (
      select 1 from public.matches f
       where f.tournament_id = v_m.tournament_id
         and f.feeds_into = v_m.bracket_game
         and f.score_a is null
    ) then
      return public._fail('waiting_on_earlier', 'This game is waiting on earlier games to finish.');
    end if;
    if v_m.feeds_into is not null and exists (
      select 1 from public.matches n
       where n.tournament_id = v_m.tournament_id
         and n.bracket_game = v_m.feeds_into
         and n.score_a is not null
    ) then
      return public._fail('locked_by_later_game', 'A later game has already been scored. Ask the host to change this one.');
    end if;
  end if;

  if not public.is_valid_score(p_score_a, p_score_b) then
    return public._fail('invalid_score', 'That is not a valid final score (to 21, win by 2).');
  end if;

  if coalesce(p_forfeit, false)
     and not ((p_score_a = 21 and p_score_b = 0) or (p_score_a = 0 and p_score_b = 21)) then
    return public._fail('invalid_forfeit', 'A forfeit is recorded as 21-0.');
  end if;

  if v_m.score_a is not distinct from p_score_a
     and v_m.score_b is not distinct from p_score_b
     and v_m.is_forfeit = coalesce(p_forfeit, false) then
    return jsonb_build_object('ok', true, 'unchanged', true, 'match', to_jsonb(v_m));
  end if;

  v_had_score := v_m.score_a is not null;
  v_who := left(nullif(trim(coalesce(p_entered_by, '')), ''), 60);

  insert into public.score_log (match_id, old_a, old_b, new_a, new_b, is_forfeit, source, entered_by)
  values (v_m.id, v_m.score_a, v_m.score_b, p_score_a, p_score_b, coalesce(p_forfeit, false), 'player', v_who);

  update public.matches
     set score_a = p_score_a,
         score_b = p_score_b,
         is_forfeit = coalesce(p_forfeit, false),
         edit_count = edit_count + case when v_had_score then 1 else 0 end,
         updated_at = now(),
         updated_by = v_who
   where id = v_m.id
   returning * into v_m;

  return jsonb_build_object('ok', true, 'match', to_jsonb(v_m));
end;
$$;

-- Freeze the opening stage and create the bracket games.
-- Pools: 18 games (11 winners, 7 losers). Swiss: 14 games (7 and 7), once
-- every Swiss game has a score and 8 teams have 3 wins and 8 have 3 losses.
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
-- games). Refuses if any bracket game has a score, unless forced.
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
