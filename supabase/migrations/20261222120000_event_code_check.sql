-- Score entry: the event-code check moves into its own function.
--
-- submit_score() keeps the same arguments, answers and rules. What changes is
-- how wrong codes are counted: per connection, using the address reported by
-- the network in front of the database, and one try at a time.
--
-- Limits, over 10 minutes: 10 wrong codes per address, and 30 per IPv6
-- network (a /64, usually one home or one phone).

alter table public.entry_attempts add column net text;
create index entry_attempts_net_at on public.entry_attempts (net, at);

-- Returns null when the code is right, otherwise the error for the caller to
-- return. Failures are recorded, so callers must RETURN the error, not raise
-- (raising would roll the record back).
create or replace function public._check_event_code(p_tournament_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_headers json := nullif(current_setting('request.headers', true), '')::json;
  v_ip text;
  v_net text;
  v_hash text;
  v_code text := upper(trim(coalesce(p_code, '')));
begin
  v_ip := coalesce(
    nullif(trim(v_headers ->> 'cf-connecting-ip'), ''),
    nullif(trim(split_part(v_headers ->> 'x-forwarded-for', ',', 1)), ''),
    'unknown'
  );
  begin
    if family(v_ip::inet) = 6 then
      v_net := network(set_masklen(v_ip::inet, 64))::text;
    end if;
  exception when others then
    v_net := null; -- not an address: count it by its text alone
  end;

  -- One check at a time per connection, so tries sent together all count.
  perform pg_advisory_xact_lock(hashtextextended('event_code:' || coalesce(v_net, v_ip), 0));

  if (select count(*) from public.entry_attempts
       where ip = v_ip and at > now() - interval '10 minutes') >= 10
     or (select count(*) from public.entry_attempts
          where net = v_net and at > now() - interval '10 minutes') >= 30 then
    return public._fail('too_many_attempts', 'Too many wrong codes. Try again in a few minutes.');
  end if;

  select event_code_hash into v_hash from public.tournament_secrets where tournament_id = p_tournament_id;
  if v_hash is null then
    return public._fail('no_event_code', 'Score entry is not open yet.');
  end if;

  if v_code = '' or extensions.crypt(v_code, v_hash) <> v_hash then
    insert into public.entry_attempts (ip, net) values (v_ip, v_net);
    delete from public.entry_attempts where at < now() - interval '1 day';
    return public._fail('bad_code', 'That event code is not right.');
  end if;

  return null;
end;
$$;

-- Only submit_score() uses it; nobody calls it directly.
revoke all on function public._check_event_code(uuid, text) from public, anon, authenticated;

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
  v_had_score boolean;
  v_who text;
  v_err jsonb;
begin
  select tournament_id into v_tid from public.matches where id = p_match_id;
  if v_tid is null then
    return public._fail('match_not_found', 'That game was not found.');
  end if;

  select * into v_t from public.tournaments where id = v_tid;

  v_err := public._check_event_code(v_tid, p_event_code);
  if v_err is not null then
    return v_err;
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
