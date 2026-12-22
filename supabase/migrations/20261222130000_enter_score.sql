-- Player score entry through enter_score, which adds two checks in front of
-- submit_score:
--
-- 1. A score is refused if the game's score changed since the player last
--    saw it. A phone with no signal keeps a score and sends it later; without
--    this check that old score would replace a newer one, such as the host's
--    correction.
-- 2. In Draw & Captains the doubles final is closed to players once the 4s
--    draft has started: the captains and the 4s semifinals come from it.
--
-- submit_score still does everything else (event code and its limit, locks,
-- validation, the log). Players can no longer call it directly, so these
-- checks can't be skipped.

create or replace function public.enter_score(
  p_match_id uuid,
  p_score_a integer,
  p_score_b integer,
  p_event_code text,
  p_seen_a integer default null,
  p_seen_b integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_m public.matches%rowtype;
begin
  -- Lock the game, so its score can't change between this check and the save.
  select * into v_m from public.matches where id = p_match_id for update;
  if not found then
    return public._fail('match_not_found', 'That game was not found.');
  end if;

  if v_m.bracket_game = 'W-F' and exists (
    select 1 from public.players
     where tournament_id = v_m.tournament_id and captain_pick is not null
  ) then
    return public._fail('draft_started', 'The 4s draft has started. Ask the host to change this score.');
  end if;

  -- The same score again is fine: a phone may resend one that was saved but
  -- whose answer never arrived.
  if (v_m.score_a is distinct from p_seen_a or v_m.score_b is distinct from p_seen_b)
     and (v_m.score_a is distinct from p_score_a or v_m.score_b is distinct from p_score_b) then
    return public._fail('score_changed', 'The score of this game has changed since you last saw it.')
      || jsonb_build_object('match', to_jsonb(v_m));
  end if;

  return public.submit_score(p_match_id, p_score_a, p_score_b, p_event_code, false, null);
end;
$$;

revoke all on function public.enter_score(uuid, integer, integer, text, integer, integer) from public;
grant execute on function public.enter_score(uuid, integer, integer, text, integer, integer)
  to anon, authenticated;

revoke execute on function public.submit_score(uuid, integer, integer, text, boolean, text)
  from anon, authenticated;
