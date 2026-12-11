-- 2026-12: Seasons and the new-season rollover. Safe to run more than once.
--
-- WHAT CHANGES
--   1. A "current season" setting (club_settings.current_season), starting
--      at 2026. Age groups are worked out for that season, not from today's
--      date, so nobody moves up until an Admin/Chairman presses
--      "Start new season" in Settings.
--   2. The age-group rule is the player's age on 31 August of the season:
--        season 2027, born April 2014   -> 13 on 31 Aug 2027 -> U14
--        season 2027, born October 2014 -> 12 on 31 Aug 2027 -> U12
--      (The old rule only looked at the birth year, which put the October
--      child in U14.) Groups: U7 U8 U9 U10, U12 (11-12), U14 (13-14),
--      U16 (15-16), U18 (17-18), Seniors (19-39), O40 (40+).
--   3. Fees per season: tiers.season_fees holds {"2026": 250, "2027": 300}.
--      Each calendar year's months are billed at that year's fee, so a new
--      fee never reprices an earlier season. A year with no fee set uses
--      the closest earlier one (or the earliest known one for years before
--      it). tiers.monthly_fee stays as "the current season's fee".
--   4. club_settings.season_started_on: the day the current season was
--      started. Payments from that day on count as "paid this season";
--      everything before is part of the brought-forward balance. Empty
--      means 1 January of the current season.
--   5. start_new_season(): the rollover itself, in one transaction, after
--      taking a backup.
--
-- The fees and season live on existing tables (tiers, club_settings), so
-- backups and restores already include them with no change to those
-- functions.

-- ---------- 1, 4. season settings ----------
alter table club_settings add column if not exists current_season int not null default 2026;
alter table club_settings add column if not exists season_started_on date;

-- ---------- 3. fees per season ----------
alter table tiers add column if not exists season_fees jsonb not null default '{}'::jsonb;

-- Every existing tier: its current fee becomes the fee for the current
-- season (and so, by the "earliest known" rule, for all earlier years too -
-- exactly how balances are worked out today).
update tiers t
   set season_fees = jsonb_build_object((select current_season from club_settings where id = 1)::text, t.monthly_fee)
 where t.season_fees = '{}'::jsonb;

-- Readable by anyone signed in (coaches and the Player Portal need it to
-- work out age groups); only the season number, nothing sensitive.
create or replace function current_club_season()
returns int
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select current_season from club_settings where id = 1), extract(year from now())::int);
$$;
grant execute on function current_club_season() to authenticated;

-- ---------- 2. age groups ----------
-- Mirrors computeAgeGroup() in src/lib/billing.js (club app) and
-- supabase/functions/_shared/billing.js (Player Portal). Keep all three in step.
create or replace function club_age_group_for_season(p_dob date, p_override text, p_season int)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  age int;
begin
  if coalesce(trim(p_override), '') <> '' then
    return trim(p_override);
  end if;
  if p_dob is null or p_season is null then
    return 'Unassigned';
  end if;
  -- Age on 31 August of the season: a birthday in September-December
  -- hasn't happened yet by then.
  age := p_season - extract(year from p_dob)::int
         - case when extract(month from p_dob) >= 9 then 1 else 0 end;
  return case
    when age <= 0  then 'Unassigned'
    when age >= 40 then 'O40'
    when age >= 19 then 'Seniors'
    when age <= 10 then 'U' || greatest(age, 7)
    when age <= 12 then 'U12'
    when age <= 14 then 'U14'
    when age <= 16 then 'U16'
    else 'U18'
  end;
end;
$$;
grant execute on function club_age_group_for_season(date, text, int) to authenticated;

-- Same signature as before (used by the store order trigger and the
-- invite-player / manage-player-guardians functions). With no p_on it now
-- uses the club's current season; with p_on it uses that date's year.
create or replace function club_age_group(p_dob date, p_override text, p_on date default null)
returns text
language plpgsql
stable
set search_path = public
as $$
begin
  return club_age_group_for_season(
    p_dob, p_override,
    case when p_on is null then current_club_season() else extract(year from p_on)::int end
  );
end;
$$;
grant execute on function club_age_group(date, text, date) to authenticated;

-- Birthday notices: use the same rule (this used to have its own copy,
-- which produced groups like 'U11'/'U13' that no team uses).
create or replace function create_birthday_notices()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  today date := (now() at time zone 'Africa/Johannesburg')::date; -- SA local calendar day
  p record;
  computed_age_group text;
begin
  delete from notices where category = 'birthday' and posted_at < now() - interval '48 hours';

  for p in
    select id, name, dob, age_group_override
    from players
    where dob is not null
      and extract(month from dob) = extract(month from today)
      and extract(day from dob) = extract(day from today)
  loop
    computed_age_group := club_age_group(p.dob, p.age_group_override);

    if computed_age_group is null or computed_age_group = 'Unassigned' then
      continue;
    end if;

    if exists (
      select 1 from notices
      where category = 'birthday'
        and related_player_id = p.id
        and posted_at::date = today
    ) then
      continue;
    end if;

    insert into notices (title, body, category, pinned, target_age_group, related_player_id, posted_by_email)
    values (
      '🎂 ' || split_part(p.name, ' ', 1) || '''s Birthday!',
      'It''s ' || split_part(p.name, ' ', 1) || '''s birthday today! Let''s all join in and wish them a Happy Birthday from the Garlandale FC family! 🎉',
      'birthday',
      true,
      computed_age_group,
      p.id,
      'Garlandale FC'
    );
  end loop;
end;
$$;

-- ---------- 5. the rollover ----------
-- p_tier_fees:   {"<tier id>": 300, ...}  fee for the new season; any tier
--                left out keeps its current fee.
-- p_overrides:   [{"player_id": "...", "age_group_override": "U12" or ""}, ...]
--                only the players whose override should change.
-- p_staff_teams: [{"staff_id": "...", "age_group": "U10"}, ...] the complete
--                coach-to-group list for the new season, or null to leave
--                assignments as they are.
-- p_clear_division_labels: forget the fixture division -> age group mapping
--                so the first import of the new season asks again.
create or replace function start_new_season(
  p_season int,
  p_tier_fees jsonb default '{}'::jsonb,
  p_overrides jsonb default '[]'::jsonb,
  p_staff_teams jsonb default null,
  p_clear_division_labels boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  cur int;
  today date := (now() at time zone 'Africa/Johannesburg')::date;
  backup_id uuid;
  o jsonb;
  n_overrides int := 0;
  n_teams int := 0;
  n_divisions int := 0;
begin
  if coalesce(current_staff_role(), '') not in ('admin', 'chairman') then
    raise exception 'Only an Admin or the Chairman can start a new season.' using errcode = '42501';
  end if;

  select current_season into cur from club_settings where id = 1 for update;
  if p_season is distinct from cur + 1 then
    raise exception 'The current season is %, so the next one to start is %.', cur, cur + 1;
  end if;

  -- Safety net first: a full backup, restorable from the Backups tab.
  backup_id := create_backup_snapshot('manual');

  -- Fees for the new season (tiers not mentioned carry their fee over).
  update tiers t
     set season_fees = t.season_fees || jsonb_build_object(p_season::text, f.fee),
         monthly_fee = f.fee
    from (
      select t2.id,
             coalesce((p_tier_fees ->> t2.id::text)::numeric, t2.monthly_fee) as fee
        from tiers t2
    ) f
   where f.id = t.id;

  -- Overrides moved up (or cleared).
  for o in select * from jsonb_array_elements(coalesce(p_overrides, '[]'::jsonb)) loop
    update players
       set age_group_override = coalesce(o ->> 'age_group_override', '')
     where id = (o ->> 'player_id')::uuid;
    n_overrides := n_overrides + 1;
  end loop;

  -- Coach assignments, if changed.
  if p_staff_teams is not null then
    delete from staff_teams;
    insert into staff_teams (staff_id, age_group)
      select distinct (x ->> 'staff_id')::uuid, trim(x ->> 'age_group')
        from jsonb_array_elements(p_staff_teams) x
       where coalesce(trim(x ->> 'age_group'), '') <> '';
    get diagnostics n_teams = row_count;
  end if;

  if p_clear_division_labels then
    delete from division_labels;
    get diagnostics n_divisions = row_count;
  end if;

  update club_settings
     set current_season = p_season,
         season_started_on = today,
         updated_at = now()
   where id = 1;

  return jsonb_build_object(
    'season', p_season,
    'started_on', today,
    'backup_id', backup_id,
    'overrides_changed', n_overrides,
    'coach_assignments', n_teams,
    'division_mappings_cleared', n_divisions
  );
end;
$$;
revoke all on function start_new_season(int, jsonb, jsonb, jsonb, boolean) from public, anon;
grant execute on function start_new_season(int, jsonb, jsonb, jsonb, boolean) to authenticated;
