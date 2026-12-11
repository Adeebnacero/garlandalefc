-- 2026-11: Fixtures automatically create, update and delete their Matchday
-- entry. Safe to run more than once.
--
-- WHAT CHANGES
--   - A fixture ADDED (spreadsheet import or "+ Add fixture") gets a
--     skeleton Matchday entry straight away: opponent, date, kickoff,
--     venue, home/away, age group, division and location. Everything else
--     (referee name, coach, captain, squad...) stays blank, the same as
--     the old "Create from Fixtures" button.
--   - A fixture CHANGED (re-import with a new time/venue, or edited in the
--     Fixtures tab) refreshes those same basic fields on its linked
--     Matchday entry. Squad, scores, officials and comments are never
--     touched. A location is only copied if the entry doesn't have one.
--   - A fixture DELETED deletes its Matchday entry too (and, via the
--     existing cascade, its squad selections), since there's no match.
--
-- NOT BACKFILLED: fixtures that already exist and have no Matchday entry
-- are left alone. Changing one of them later does not create an entry
-- either; only newly added fixtures do. "Create from Fixtures" on the
-- Matchday tab still works for those by hand.
--
-- WHY A TRIGGER: Treasurers can import fixtures but have no access to the
-- matches table, so doing this from the browser would fail for them. The
-- trigger runs as the database owner, but it can only be reached by
-- someone who is already allowed to write to fixtures (RLS on fixtures is
-- unchanged).
--
-- Restoring a backup (gfc.restoring = 'on') skips all of this: the backup
-- already holds the exact matches rows, and creating extra ones would
-- clash with them.

-- Location columns already exist in production (added alongside the
-- Player Portal); declared here so this file also runs on a fresh database.
alter table fixtures add column if not exists location_link text;
alter table fixtures add column if not exists location_embed text;
alter table matches add column if not exists location_link text;
alter table matches add column if not exists location_embed text;

create or replace function sync_fixture_to_matchday()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Manual fixtures carry a synthetic "manual:<age group>" division key;
  -- that's an internal matching key, not something to print on a team sheet.
  new_division text := case when new.division_key like 'manual:%' then '' else coalesce(new.division_key, '') end;
begin
  if current_setting('gfc.restoring', true) = 'on' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    insert into matches (
      fixture_id, opponent, match_date, kickoff_time, venue, home_away,
      age_group, division, location_link, location_embed
    ) values (
      new.id, new.opponent, new.match_date, new.kickoff_time, coalesce(new.venue, ''),
      coalesce(new.home_away, 'H'), coalesce(new.squad_age_group, ''), new_division,
      nullif(new.location_link, ''), nullif(new.location_embed, '')
    )
    on conflict (fixture_id) do nothing;
    return new;
  end if;

  -- UPDATE: only refresh an entry that already exists; skip if none of the
  -- copied fields actually changed (every re-import touches updated_at).
  if new.opponent        is distinct from old.opponent
     or new.match_date      is distinct from old.match_date
     or new.kickoff_time    is distinct from old.kickoff_time
     or new.venue           is distinct from old.venue
     or new.home_away       is distinct from old.home_away
     or new.squad_age_group is distinct from old.squad_age_group
     or new.division_key    is distinct from old.division_key
     or new.location_link   is distinct from old.location_link
     or new.location_embed  is distinct from old.location_embed
  then
    update matches m set
      opponent       = new.opponent,
      match_date     = new.match_date,
      kickoff_time   = new.kickoff_time,
      venue          = coalesce(new.venue, ''),
      home_away      = coalesce(new.home_away, 'H'),
      age_group      = coalesce(new.squad_age_group, ''),
      division       = new_division,
      location_link  = coalesce(nullif(m.location_link, ''), nullif(new.location_link, '')),
      location_embed = coalesce(nullif(m.location_embed, ''), nullif(new.location_embed, ''))
    where m.fixture_id = new.id;
  end if;
  return new;
end;
$$;

create or replace function delete_matchday_for_fixture()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_setting('gfc.restoring', true) = 'on' then
    return old;
  end if;
  -- match_squad rows go with it (match_squad.match_id ... on delete cascade).
  delete from matches where fixture_id = old.id;
  return old;
end;
$$;

drop trigger if exists fixtures_sync_matchday on fixtures;
create trigger fixtures_sync_matchday
  after insert or update on fixtures
  for each row execute function sync_fixture_to_matchday();

-- BEFORE delete so the Matchday entry is removed while it still points at
-- this fixture (the foreign key would otherwise just null it out).
drop trigger if exists fixtures_delete_matchday on fixtures;
create trigger fixtures_delete_matchday
  before delete on fixtures
  for each row execute function delete_matchday_for_fixture();
