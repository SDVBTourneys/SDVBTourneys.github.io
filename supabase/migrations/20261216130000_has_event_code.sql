-- Lets the host page show whether a tournament has an event code yet.
-- Players cannot enter scores until one is set, and codes are stored per
-- tournament (hashed, in tournament_secrets, which nobody can read directly),
-- so a new tournament starts without one.

create or replace function public.has_event_code(p_tournament_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  return exists (select 1 from public.tournament_secrets where tournament_id = p_tournament_id);
end;
$$;

revoke all on function public.has_event_code(uuid) from public;
grant execute on function public.has_event_code(uuid) to authenticated;
