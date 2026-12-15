-- Tournament Hub: schema, security, and score-entry functions.
--
-- Security model
--   * Visitors (anon) can READ tournaments, teams, matches and manual tiebreak
--     orders. They cannot write to any table directly.
--   * Players enter scores only through submit_score(), which checks the shared
--     event code on the server, validates the score, enforces the locks, and
--     logs every change.
--   * The host (a row in public.admins) can manage tournaments, teams and the
--     schedule directly, and change scores only through admin_set_score() so
--     every change is logged.
--   * Nothing secret lives in this file. The event code is set later with
--     set_event_code(); the admin row is added once in the SQL editor.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Scoring rule: games to 21, win by 2, no cap.
-- The winner's score must equal max(21, loser + 2).
-- ---------------------------------------------------------------------------

create or replace function public.is_valid_score(a integer, b integer)
returns boolean
language sql
immutable
parallel safe
as $$
  select a is not null and b is not null
     and a >= 0 and b >= 0 and a <> b
     and greatest(a, b) = greatest(21, least(a, b) + 2)
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.tournaments (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  event_date date,
  status text not null default 'setup'
    check (status in ('setup', 'pool_play', 'playoffs', 'complete')),
  pools_finalized boolean not null default false,
  entry_open boolean not null default true,
  locked boolean not null default false,
  is_current boolean not null default false,
  created_at timestamptz not null default now()
);

-- At most one tournament is "current" (the one the hub shows).
create unique index tournaments_one_current
  on public.tournaments (is_current) where is_current;

create table public.teams (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  players text,
  pool text check (pool in ('A', 'B', 'C', 'D')),
  slot smallint check (slot between 1 and 5),
  created_at timestamptz not null default now(),
  unique (tournament_id, name),
  check ((pool is null) = (slot is null))
);

create unique index teams_pool_slot
  on public.teams (tournament_id, pool, slot) where pool is not null;

create table public.matches (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  stage text not null check (stage in ('pool', 'winners', 'losers')),
  pool text check (pool in ('A', 'B', 'C', 'D')),
  game_number smallint,
  court smallint,
  -- Bracket games only. Teams in bracket games are not stored: the site works
  -- out who plays whom from standings and results, so a corrected score
  -- re-flows the bracket automatically.
  bracket_game text,
  feeds_into text,
  team_a uuid references public.teams (id),
  team_b uuid references public.teams (id),
  score_a smallint,
  score_b smallint,
  is_forfeit boolean not null default false,
  edit_count integer not null default 0,
  updated_at timestamptz,
  updated_by text,
  created_at timestamptz not null default now(),
  constraint matches_shape check (
    (stage = 'pool'
      and pool is not null and game_number is not null
      and team_a is not null and team_b is not null and team_a <> team_b
      and bracket_game is null)
    or
    (stage in ('winners', 'losers') and bracket_game is not null and pool is null)
  ),
  constraint matches_score_valid check (
    (score_a is null and score_b is null) or public.is_valid_score(score_a, score_b)
  ),
  constraint matches_forfeit_score check (
    not is_forfeit
    or (score_a = 21 and score_b = 0)
    or (score_a = 0 and score_b = 21)
  )
);

create unique index matches_pool_game
  on public.matches (tournament_id, pool, game_number) where stage = 'pool';
create unique index matches_bracket_game
  on public.matches (tournament_id, bracket_game) where bracket_game is not null;
create index matches_tournament on public.matches (tournament_id);

-- Every score change, for the audit trail and the "edited" badge.
create table public.score_log (
  id bigint generated always as identity primary key,
  match_id uuid not null references public.matches (id) on delete cascade,
  old_a smallint,
  old_b smallint,
  new_a smallint,
  new_b smallint,
  is_forfeit boolean not null default false,
  source text not null check (source in ('player', 'admin')),
  entered_by text,
  note text,
  created_at timestamptz not null default now()
);

create index score_log_match on public.score_log (match_id);

-- Host decisions for ties the rules cannot break. Lower order_no ranks higher.
--   scope 'pool'  -> within one pool's standings
--   scope 'cross' -> when ranking same-place teams across pools for seeding
create table public.manual_order (
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  scope text not null check (scope in ('pool', 'cross')),
  team_id uuid not null references public.teams (id) on delete cascade,
  order_no smallint not null,
  primary key (tournament_id, scope, team_id)
);

-- Private tables: no grants, no policies. Only the functions below touch them.
create table public.tournament_secrets (
  tournament_id uuid primary key references public.tournaments (id) on delete cascade,
  event_code_hash text not null
);

create table public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.entry_attempts (
  id bigint generated always as identity primary key,
  ip text not null,
  at timestamptz not null default now()
);

create index entry_attempts_ip_at on public.entry_attempts (ip, at);

alter table public.tournaments enable row level security;
alter table public.teams enable row level security;
alter table public.matches enable row level security;
alter table public.score_log enable row level security;
alter table public.manual_order enable row level security;
alter table public.tournament_secrets enable row level security;
alter table public.admins enable row level security;
alter table public.entry_attempts enable row level security;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = (select auth.uid()))
$$;

create or replace function public._fail(code text, message text)
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object('ok', false, 'error', code, 'message', message)
$$;

-- ---------------------------------------------------------------------------
-- Player score entry (no accounts; protected by the shared event code)
-- ---------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------
-- Host functions (all require an admin account)
-- ---------------------------------------------------------------------------

-- Set a score, or clear it by passing null for both scores. Bypasses the event
-- code and the locks, and is always logged.
create or replace function public.admin_set_score(
  p_match_id uuid,
  p_score_a integer,
  p_score_b integer,
  p_forfeit boolean default false,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_m public.matches%rowtype;
  v_clearing boolean := (p_score_a is null and p_score_b is null);
  v_had_score boolean;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_m from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'match not found';
  end if;

  if not v_clearing then
    if not public.is_valid_score(p_score_a, p_score_b) then
      raise exception 'not a valid final score (to 21, win by 2)';
    end if;
    if coalesce(p_forfeit, false)
       and not ((p_score_a = 21 and p_score_b = 0) or (p_score_a = 0 and p_score_b = 21)) then
      raise exception 'a forfeit is recorded as 21-0';
    end if;
  end if;

  v_had_score := v_m.score_a is not null;

  insert into public.score_log (match_id, old_a, old_b, new_a, new_b, is_forfeit, source, entered_by, note)
  values (v_m.id, v_m.score_a, v_m.score_b, p_score_a, p_score_b,
          coalesce(p_forfeit, false) and not v_clearing, 'admin', 'host', left(p_note, 200));

  update public.matches
     set score_a = p_score_a,
         score_b = p_score_b,
         is_forfeit = coalesce(p_forfeit, false) and not v_clearing,
         edit_count = edit_count + case when v_had_score and not v_clearing then 1 else 0 end,
         updated_at = now(),
         updated_by = 'host'
   where id = v_m.id
   returning * into v_m;

  return jsonb_build_object('ok', true, 'match', to_jsonb(v_m));
end;
$$;

-- Set or change the shared event code. Stored hashed; case-insensitive.
create or replace function public.set_event_code(p_tournament_id uuid, p_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_code text := upper(trim(coalesce(p_code, '')));
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  if length(v_code) < 6 then
    raise exception 'event code must be at least 6 characters';
  end if;
  if not exists (select 1 from public.tournaments where id = p_tournament_id) then
    raise exception 'tournament not found';
  end if;

  insert into public.tournament_secrets (tournament_id, event_code_hash)
  values (p_tournament_id, extensions.crypt(v_code, extensions.gen_salt('bf')))
  on conflict (tournament_id) do update set event_code_hash = excluded.event_code_hash;
end;
$$;

-- Freeze pool play and create the 18 bracket games (11 winners, 7 losers).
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
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'tournament not found';
  end if;
  if v_t.pools_finalized then
    raise exception 'pools are already finalized';
  end if;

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

  update public.tournaments
     set pools_finalized = true, status = 'playoffs'
   where id = p_tournament_id;
end;
$$;

-- Undo finalize_pools. Refuses if any bracket game has a score, unless forced.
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
     where tournament_id = p_tournament_id and stage <> 'pool' and score_a is not null
  ) then
    raise exception 'bracket games have already been scored; pass p_force to reopen anyway';
  end if;

  delete from public.matches where tournament_id = p_tournament_id and stage <> 'pool';
  update public.tournaments
     set pools_finalized = false, status = 'pool_play'
   where id = p_tournament_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants. Be explicit rather than rely on project defaults.
-- ---------------------------------------------------------------------------

revoke all on public.tournaments, public.teams, public.matches, public.score_log,
              public.manual_order, public.tournament_secrets, public.admins,
              public.entry_attempts
  from anon, authenticated;

grant select on public.tournaments, public.teams, public.matches, public.manual_order
  to anon, authenticated;
grant select on public.score_log to authenticated;

grant insert, update, delete on public.tournaments, public.teams, public.manual_order
  to authenticated;

-- Scores on matches change only through submit_score / admin_set_score.
grant insert (tournament_id, stage, pool, game_number, court, team_a, team_b, bracket_game, feeds_into)
  on public.matches to authenticated;
grant update (game_number, court, team_a, team_b) on public.matches to authenticated;
grant delete on public.matches to authenticated;

-- Row-level security policies
create policy "anyone can read tournaments" on public.tournaments
  for select to anon, authenticated using (true);
create policy "anyone can read teams" on public.teams
  for select to anon, authenticated using (true);
create policy "anyone can read matches" on public.matches
  for select to anon, authenticated using (true);
create policy "anyone can read manual order" on public.manual_order
  for select to anon, authenticated using (true);

create policy "admin manages tournaments" on public.tournaments
  for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "admin manages teams" on public.teams
  for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "admin manages matches" on public.matches
  for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "admin manages manual order" on public.manual_order
  for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "admin reads score log" on public.score_log
  for select to authenticated using ((select public.is_admin()));

-- Function privileges. New functions are callable by everyone by default, so
-- lock the host functions to signed-in users (and each one re-checks is_admin).
revoke all on function public.submit_score(uuid, integer, integer, text, boolean, text) from public;
revoke all on function public.admin_set_score(uuid, integer, integer, boolean, text) from public;
revoke all on function public.set_event_code(uuid, text) from public;
revoke all on function public.finalize_pools(uuid) from public;
revoke all on function public.reopen_pools(uuid, boolean) from public;

grant execute on function public.submit_score(uuid, integer, integer, text, boolean, text)
  to anon, authenticated;
grant execute on function public.admin_set_score(uuid, integer, integer, boolean, text) to authenticated;
grant execute on function public.set_event_code(uuid, text) to authenticated;
grant execute on function public.finalize_pools(uuid) to authenticated;
grant execute on function public.reopen_pools(uuid, boolean) to authenticated;
grant execute on function public.is_admin() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Live updates for the hub
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.matches;
    alter publication supabase_realtime add table public.tournaments;
  end if;
end $$;
