-- Lighter live updates for the Tournament Hub.
--
-- Every phone with the hub open checks for changes every few seconds. Instead
-- of downloading every match each time, it reads one small number,
-- tournaments.data_version, and fetches the rest only when that number moved.
-- Any change to a tournament's teams, matches or tie decisions bumps it.

alter table public.tournaments
  add column data_version bigint not null default 0;

create or replace function public.bump_data_version()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.tournaments
     set data_version = data_version + 1
   where id = case when tg_op = 'DELETE' then old.tournament_id else new.tournament_id end;
  -- A row moved to another tournament changes both.
  if tg_op = 'UPDATE' and new.tournament_id is distinct from old.tournament_id then
    update public.tournaments set data_version = data_version + 1 where id = old.tournament_id;
  end if;
  return null;
end;
$$;

revoke all on function public.bump_data_version() from public;

create trigger matches_bump_data_version
  after insert or update or delete on public.matches
  for each row execute function public.bump_data_version();

create trigger teams_bump_data_version
  after insert or update or delete on public.teams
  for each row execute function public.bump_data_version();

create trigger manual_order_bump_data_version
  after insert or update or delete on public.manual_order
  for each row execute function public.bump_data_version();
