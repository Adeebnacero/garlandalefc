-- 2026-12: Coaches can only edit players in their own teams, and can't
-- change a player's email or Player Portal login link.
--
-- WHY: invite-player (Nov 2026) lets a coach invite only the email on file,
-- for players in their own teams. But the players table let a coach UPDATE
-- and DELETE every player in the club, so a coach could:
--   1. change any child's email to their own (or move the child into their
--      team by editing dob / age_group_override), then invite themselves -
--      gaining that child's details, balance and private messages; or
--   2. write a login id straight into the legacy players.user_id column,
--      skipping the 2-login limit and the notice to the other guardians.
--
-- Now:
--   - Coach UPDATE/DELETE only on players in an age group they're assigned
--     to (staff_teams), and an update must leave the player in one of their
--     teams. Admin/Chairman are unaffected.
--   - Only Admin/Chairman (or the server: Edge Functions, cron, restore) can
--     change players.email or players.user_id. Coaches who need a contact
--     email changed ask an Admin. Parents still update their own contact
--     details through the Player Portal's update-my-profile function.
--   - Coaches can still add new players (INSERT), but not with a login link.
--
-- Safe to run more than once.

-- True when the logged-in coach is assigned to the age group this player
-- falls in (same rules as invite-player / manage-player-guardians).
create or replace function public.coach_covers_player(p_dob date, p_override text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from staff_teams st
    where st.staff_id = current_staff_id()
      and lower(btrim(st.age_group)) = lower(btrim(club_age_group(p_dob, coalesce(p_override, ''))))
  );
$$;

revoke all on function public.coach_covers_player(date, text) from public, anon;
grant execute on function public.coach_covers_player(date, text) to authenticated;

drop policy if exists "players_update" on players;
create policy "players_update" on players for update
  using (
    has_permission('players', 'update')
    and (current_staff_role() is distinct from 'coach' or coach_covers_player(dob, age_group_override))
  )
  with check (
    has_permission('players', 'update')
    and (current_staff_role() is distinct from 'coach' or coach_covers_player(dob, age_group_override))
  );

drop policy if exists "players_delete" on players;
create policy "players_delete" on players for delete
  using (
    has_permission('players', 'delete')
    and (current_staff_role() is distinct from 'coach' or coach_covers_player(dob, age_group_override))
  );

-- Email and login link: Admin/Chairman or server only.
create or replace function public.protect_player_identity_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_setting('gfc.restoring', true) = 'on' then return new; end if;
  if auth.uid() is null then return new; end if;   -- Edge Functions (service role), cron, SQL editor
  if is_admin_level() then return new; end if;
  if current_staff_id() is null then return new; end if;  -- parents: enforce_player_profile_whitelist handles them

  if tg_op = 'INSERT' then
    if new.user_id is not null then
      raise exception 'Only an Admin or Chairman can link a Player Portal login to a player.' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'Only an Admin or Chairman can change a player''s Player Portal login.' using errcode = '42501';
  end if;
  if lower(btrim(coalesce(new.email, ''))) is distinct from lower(btrim(coalesce(old.email, ''))) then
    raise exception 'Only an Admin or Chairman can change a player''s email address. Ask an Admin to update it.' using errcode = '42501';
  end if;
  return new;
end $$;

revoke all on function public.protect_player_identity_fields() from public, anon, authenticated;

drop trigger if exists players_protect_identity_fields on players;
create trigger players_protect_identity_fields before insert or update on players
  for each row execute function public.protect_player_identity_fields();
