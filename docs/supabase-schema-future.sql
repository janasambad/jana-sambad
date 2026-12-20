-- =====================================================================
-- Jana Sambad: Civic Governance Feedback & Social Work Platform
-- PostgreSQL 15+ / Supabase schema (MVP)
-- Run in Supabase SQL editor. Uses auth.users for login.
-- =====================================================================

create extension if not exists "pgcrypto";
create extension if not exists "pg_trgm";   -- fast fuzzy search on names/descriptions

-- ---------------------------------------------------------------------
-- 1. ENUMS
-- ---------------------------------------------------------------------
create type app_role        as enum ('super_admin','committee_lead','volunteer','citizen');
create type submission_type as enum ('complaint','suggestion','disagreement','feedback');
create type feedback_status as enum ('new','assigned','in_progress','resolved','rejected');
create type local_level_type as enum ('metropolitan','sub_metropolitan','municipality','rural_municipality');
create type committee_level as enum ('constituency','local_level','ward');
create type committee_role  as enum ('coordinator','vice_coordinator','secretary','treasurer','member');
create type blood_group     as enum ('A+','A-','B+','B-','AB+','AB-','O+','O-');
create type donor_status    as enum ('available','recently_donated','unavailable');
create type article_status  as enum ('draft','review','published','archived');
create type reaction_kind   as enum ('support','neutral','oppose');
create type task_status     as enum ('open','in_progress','done','cancelled');

-- ---------------------------------------------------------------------
-- 2. GEOGRAPHIC HIERARCHY
--    Province > District > Local level (Palika) > Ward
--    Election constituency (Chhetra) is a parallel hierarchy under District;
--    each WARD belongs to exactly one constituency, which is how Nepal's
--    delimitation works (a Palika can be split across constituencies).
-- ---------------------------------------------------------------------
create table provinces (
  id        smallserial primary key,
  code      smallint unique not null,          -- 1..7
  name_en   text not null,
  name_ne   text not null
);

create table districts (
  id          smallserial primary key,
  province_id smallint not null references provinces(id),
  name_en     text not null,
  name_ne     text not null,
  unique (province_id, name_en)
);

create table constituencies (                  -- Pratinidhi Sabha / HoR constituencies
  id          serial primary key,
  district_id smallint not null references districts(id),
  number      smallint not null,               -- Kathmandu-4 -> 4
  name_en     text generated always as (number::text) stored,
  unique (district_id, number)
);

create table local_levels (                    -- Palika
  id          serial primary key,
  district_id smallint not null references districts(id),
  type        local_level_type not null,
  name_en     text not null,
  name_ne     text not null,
  ward_count  smallint not null check (ward_count between 1 and 40),
  unique (district_id, name_en)
);

create table wards (
  id              serial primary key,
  local_level_id  int not null references local_levels(id) on delete cascade,
  number          smallint not null,
  constituency_id int references constituencies(id),
  unique (local_level_id, number)
);
create index on wards(constituency_id);

-- ---------------------------------------------------------------------
-- 3. USERS & RBAC
-- ---------------------------------------------------------------------
create table profiles (
  id             uuid primary key references auth.users(id) on delete cascade,
  full_name      text,
  phone          text,
  preferred_lang text not null default 'ne' check (preferred_lang in ('en','ne')),
  ward_id        int references wards(id),
  created_at     timestamptz not null default now()
);

-- A user can hold several roles; committee_lead is scoped to a committee
create table user_roles (
  user_id      uuid not null references profiles(id) on delete cascade,
  role         app_role not null,
  committee_id uuid,                            -- FK added after committees exist
  granted_by   uuid references profiles(id),
  granted_at   timestamptz not null default now(),
  primary key (user_id, role, committee_id)
);

create or replace function has_role(r app_role) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from user_roles where user_id = auth.uid() and role = r);
$$;

-- ---------------------------------------------------------------------
-- 4. COMMITTEES (Chhetra / Palika / Ward)
-- ---------------------------------------------------------------------
create table committees (
  id              uuid primary key default gen_random_uuid(),
  level           committee_level not null,
  parent_id       uuid references committees(id),       -- ward -> palika -> constituency
  constituency_id int references constituencies(id),
  local_level_id  int references local_levels(id),
  ward_id         int references wards(id),
  name_en         text not null,
  name_ne         text not null,
  is_active       boolean not null default true,
  created_by      uuid references profiles(id),
  created_at      timestamptz not null default now(),
  check (
    (level = 'constituency' and constituency_id is not null) or
    (level = 'local_level'  and local_level_id  is not null) or
    (level = 'ward'         and ward_id         is not null)
  )
);
create unique index committees_one_per_area on committees
  (level, coalesce(constituency_id,0), coalesce(local_level_id,0), coalesce(ward_id,0))
  where is_active;

alter table user_roles
  add constraint user_roles_committee_fk foreign key (committee_id) references committees(id);

create table committee_members (
  id           uuid primary key default gen_random_uuid(),
  committee_id uuid not null references committees(id) on delete cascade,
  user_id      uuid references profiles(id),          -- null if member has no app login
  full_name    text not null,
  phone        text,
  role         committee_role not null default 'member',
  joined_on    date not null default current_date,
  is_active    boolean not null default true
);
create index on committee_members(committee_id);

-- ---------------------------------------------------------------------
-- 5. CITIZEN FEEDBACK / GRIEVANCES (Gunaso, Sujab ...)
-- ---------------------------------------------------------------------
create table topics (
  id       smallserial primary key,
  slug     text unique not null,         -- roads, health, education, electricity, water, corruption, other
  name_en  text not null,
  name_ne  text not null,
  sort     smallint not null default 0
);

create table feedback (
  id              uuid primary key default gen_random_uuid(),
  tracking_code   text unique not null default ('JS-' || to_char(now(),'YYMMDD') || '-' || substr(md5(random()::text),1,5)),
  type            submission_type not null,
  topic_id        smallint not null references topics(id),
  ward_id         int not null references wards(id),
  -- denormalised for fast aggregation (filled by trigger)
  local_level_id  int references local_levels(id),
  constituency_id int references constituencies(id),
  district_id     smallint references districts(id),
  province_id     smallint references provinces(id),
  description     text not null check (char_length(description) between 10 and 4000),
  is_anonymous    boolean not null default false,
  submitted_by    uuid references profiles(id),         -- null when anonymous
  contact_name    text,
  contact_phone   text,
  status          feedback_status not null default 'new',
  assigned_committee_id uuid references committees(id),
  resolved_at     timestamptz,
  created_at      timestamptz not null default now(),
  check (not is_anonymous or (submitted_by is null and contact_name is null and contact_phone is null))
);
create index on feedback (created_at desc);
create index on feedback (topic_id, created_at);
create index on feedback (local_level_id, created_at);
create index on feedback (constituency_id, created_at);
create index on feedback (assigned_committee_id, status);
create index feedback_desc_trgm on feedback using gin (description gin_trgm_ops);

create table feedback_attachments (
  id           uuid primary key default gen_random_uuid(),
  feedback_id  uuid not null references feedback(id) on delete cascade,
  storage_path text not null,           -- Supabase Storage: bucket "attachments"
  mime_type    text,
  size_bytes   int check (size_bytes <= 10 * 1024 * 1024)
);

create table feedback_events (          -- audit trail: status changes, assignments, notes
  id          bigserial primary key,
  feedback_id uuid not null references feedback(id) on delete cascade,
  actor_id    uuid references profiles(id),
  from_status feedback_status,
  to_status   feedback_status,
  note        text,
  created_at  timestamptz not null default now()
);

-- Fill geography columns from ward_id
create or replace function feedback_fill_geo() returns trigger language plpgsql as $$
begin
  select w.local_level_id, w.constituency_id, ll.district_id, d.province_id
    into new.local_level_id, new.constituency_id, new.district_id, new.province_id
  from wards w join local_levels ll on ll.id = w.local_level_id
               join districts d on d.id = ll.district_id
  where w.id = new.ward_id;
  if new.status = 'resolved' and new.resolved_at is null then new.resolved_at := now(); end if;
  return new;
end $$;
create trigger trg_feedback_geo before insert or update of ward_id, status on feedback
  for each row execute function feedback_fill_geo();

-- Auto-route a new submission to the ward committee, else palika committee
create or replace function feedback_autoassign() returns trigger language plpgsql as $$
begin
  if new.assigned_committee_id is null then
    select id into new.assigned_committee_id from committees
     where is_active and ((level='ward' and ward_id=new.ward_id)
                       or (level='local_level' and local_level_id=new.local_level_id))
     order by (level='ward') desc limit 1;
    if new.assigned_committee_id is not null then new.status := 'assigned'; end if;
  end if;
  return new;
end $$;
create trigger trg_feedback_assign before insert on feedback
  for each row execute function feedback_autoassign();

-- ---------------------------------------------------------------------
-- 6. ANALYTICS VIEWS (counts + percentages the dashboard reads)
-- ---------------------------------------------------------------------
create or replace view v_feedback_topic_share as
select date_trunc('day', f.created_at)::date as day,
       f.province_id, f.district_id, f.constituency_id, f.local_level_id, f.ward_id,
       f.type, t.slug as topic, count(*) as n
from feedback f join topics t on t.id = f.topic_id
group by 1,2,3,4,5,6,7,8;

-- Parameterised aggregate: exact counts and % for any filter combination
create or replace function feedback_summary(
  p_from timestamptz default now() - interval '30 days',
  p_to   timestamptz default now(),
  p_local_level int default null, p_constituency int default null,
  p_ward int default null, p_type submission_type default null)
returns table (topic text, n bigint, pct numeric)
language sql stable as $$
  with f as (
    select t.slug from feedback f join topics t on t.id=f.topic_id
    where f.created_at between p_from and p_to
      and (p_local_level  is null or f.local_level_id  = p_local_level)
      and (p_constituency is null or f.constituency_id = p_constituency)
      and (p_ward         is null or f.ward_id         = p_ward)
      and (p_type         is null or f.type            = p_type))
  select slug, count(*), round(100.0*count(*)/nullif(sum(count(*)) over (),0),1)
  from f group by slug order by 2 desc;
$$;

-- ---------------------------------------------------------------------
-- 7. SUGGESTION ARTICLES (Sujab Lekh) + ENGAGEMENT
-- ---------------------------------------------------------------------
create table articles (
  id           uuid primary key default gen_random_uuid(),
  slug         text unique not null,
  title_en     text,
  title_ne     text,
  body_en      text,
  body_ne      text,
  topic_id     smallint references topics(id),
  local_level_id int references local_levels(id),     -- optional geographic focus
  cover_path   text,
  status       article_status not null default 'draft',
  author_id    uuid not null references profiles(id),
  published_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (title_en is not null or title_ne is not null)
);

create table article_views (            -- one row per day per article (cheap counters)
  article_id uuid not null references articles(id) on delete cascade,
  day        date not null default current_date,
  views      int not null default 0,
  primary key (article_id, day)
);

create table article_reactions (
  article_id uuid not null references articles(id) on delete cascade,
  user_id    uuid not null references profiles(id) on delete cascade,
  kind       reaction_kind not null,
  created_at timestamptz not null default now(),
  primary key (article_id, user_id)       -- one reaction per user
);

create table article_comments (
  id         uuid primary key default gen_random_uuid(),
  article_id uuid not null references articles(id) on delete cascade,
  user_id    uuid references profiles(id),
  body       text not null check (char_length(body) between 1 and 2000),
  sentiment  reaction_kind,               -- user-picked or ML-scored
  is_hidden  boolean not null default false,
  created_at timestamptz not null default now()
);

create or replace view v_article_engagement as
select a.id, a.title_en, a.title_ne, a.status,
  coalesce((select sum(views) from article_views v where v.article_id=a.id),0) as views,
  (select count(*) from article_reactions r where r.article_id=a.id and r.kind='support') as supports,
  (select count(*) from article_reactions r where r.article_id=a.id and r.kind='neutral') as neutral,
  (select count(*) from article_reactions r where r.article_id=a.id and r.kind='oppose')  as opposes,
  (select count(*) from article_comments c where c.article_id=a.id and not c.is_hidden)   as comments
from articles a;

-- ---------------------------------------------------------------------
-- 8. MODULE REGISTRY (pluggable social-work modules)
-- ---------------------------------------------------------------------
create table modules (
  key        text primary key,            -- 'blood_donors', 'disaster_relief', ...
  name_en    text not null,
  name_ne    text not null,
  icon       text,
  route      text not null,               -- '/modules/blood-donors'
  roles      app_role[] not null default '{super_admin,committee_lead,volunteer,citizen}',
  is_enabled boolean not null default true,
  sort       smallint not null default 100,
  config     jsonb not null default '{}'
);

-- ---------------------------------------------------------------------
-- 9. MODULE: EMERGENCY BLOOD DONOR DIRECTORY
-- ---------------------------------------------------------------------
create table blood_donors (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid unique references profiles(id),   -- null if added by admin
  full_name        text not null,
  blood_group      blood_group not null,
  phone            text not null check (phone ~ '^\+?[0-9]{7,15}$'),
  ward_id          int not null references wards(id),
  constituency_id  int references constituencies(id),
  local_level_id   int references local_levels(id),
  last_donation_on date,
  opted_out        boolean not null default false,       -- donor marks themself unavailable
  consent_public_phone boolean not null default true,
  added_by         uuid references profiles(id),
  verified         boolean not null default false,
  created_at       timestamptz not null default now()
);
create index on blood_donors (blood_group, local_level_id);
create index on blood_donors (blood_group, constituency_id);

-- Status is derived, never stale: 90-day deferral after donation
create or replace view v_blood_donors as
select d.*,
  case when d.opted_out then 'unavailable'::donor_status
       when d.last_donation_on > current_date - 90 then 'recently_donated'::donor_status
       else 'available'::donor_status end as status
from blood_donors d where d.consent_public_phone;

-- Who can give to whom
create table blood_compatibility (
  recipient blood_group, donor blood_group, primary key (recipient, donor)
);
insert into blood_compatibility values
 ('O-','O-'),
 ('O+','O+'),('O+','O-'),
 ('A-','A-'),('A-','O-'),
 ('A+','A+'),('A+','A-'),('A+','O+'),('A+','O-'),
 ('B-','B-'),('B-','O-'),
 ('B+','B+'),('B+','B-'),('B+','O+'),('B+','O-'),
 ('AB-','AB-'),('AB-','A-'),('AB-','B-'),('AB-','O-'),
 ('AB+','A+'),('AB+','A-'),('AB+','B+'),('AB+','B-'),('AB+','O+'),('AB+','O-'),('AB+','AB+'),('AB+','AB-');

-- ---------------------------------------------------------------------
-- 10. TASKS (social work + grievance follow-up for committees)
-- ---------------------------------------------------------------------
create table tasks (
  id           uuid primary key default gen_random_uuid(),
  committee_id uuid not null references committees(id) on delete cascade,
  feedback_id  uuid references feedback(id),             -- optional link to a grievance
  module_key   text references modules(key),             -- optional link to a module
  title        text not null,
  details      text,
  assignee_member_id uuid references committee_members(id),
  status       task_status not null default 'open',
  due_on       date,
  created_by   uuid references profiles(id),
  created_at   timestamptz not null default now()
);
create index on tasks (committee_id, status);

-- ---------------------------------------------------------------------
-- 11. ROW LEVEL SECURITY
-- ---------------------------------------------------------------------
alter table feedback          enable row level security;
alter table blood_donors      enable row level security;
alter table articles          enable row level security;
alter table article_comments  enable row level security;
alter table article_reactions enable row level security;
alter table committees        enable row level security;
alter table committee_members enable row level security;
alter table tasks             enable row level security;

-- Feedback: anyone (incl. anon key) may submit; only admins / the assigned committee read
create policy fb_insert on feedback for insert to anon, authenticated with check (true);
create policy fb_admin  on feedback for all using (has_role('super_admin'));
create policy fb_committee on feedback for select using (
  assigned_committee_id in (select committee_id from user_roles where user_id = auth.uid()));
create policy fb_committee_upd on feedback for update using (
  assigned_committee_id in (select committee_id from user_roles where user_id = auth.uid()));
create policy fb_own on feedback for select using (submitted_by = auth.uid());

-- Blood donors: public search via the view; self-manage own row; admins all
create policy bd_read   on blood_donors for select using (true);
create policy bd_self   on blood_donors for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy bd_admin  on blood_donors for all using (has_role('super_admin') or has_role('committee_lead'));

-- Articles: published are public; authors/admins manage
create policy ar_read  on articles for select using (status = 'published' or author_id = auth.uid() or has_role('super_admin'));
create policy ar_write on articles for all using (has_role('super_admin') or (has_role('committee_lead') and author_id = auth.uid()));
create policy ac_read  on article_comments for select using (not is_hidden);
create policy ac_write on article_comments for insert to authenticated with check (user_id = auth.uid());
create policy rx_write on article_reactions for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Committees: readable by signed-in users; editable by super admin; leads manage own members/tasks
create policy cm_read  on committees for select to authenticated using (true);
create policy cm_admin on committees for all using (has_role('super_admin'));
create policy mem_read on committee_members for select to authenticated using (true);
create policy mem_lead on committee_members for all using (
  has_role('super_admin') or committee_id in (select committee_id from user_roles where user_id = auth.uid()));
create policy task_lead on tasks for all using (
  has_role('super_admin') or committee_id in (select committee_id from user_roles where user_id = auth.uid()));

-- ---------------------------------------------------------------------
-- 12. REALTIME (dashboard subscribes to inserts/updates)
-- ---------------------------------------------------------------------
alter publication supabase_realtime add table feedback, blood_donors, tasks, article_comments;

-- ---------------------------------------------------------------------
-- 13. SEED (topics + modules)
-- ---------------------------------------------------------------------
insert into topics (slug,name_en,name_ne,sort) values
 ('roads','Roads','सडक',1),('health','Health','स्वास्थ्य',2),('education','Education','शिक्षा',3),
 ('electricity','Electricity','बिजुली',4),('water','Water','खानेपानी',5),
 ('corruption','Corruption','भ्रष्टाचार',6),('other','Other','अन्य',7);

insert into modules (key,name_en,name_ne,icon,route,sort) values
 ('feedback','Grievances & Suggestions','गुनासो र सुझाव','message','/feedback',10),
 ('articles','Suggestion Articles','सुझाव लेख','article','/articles',20),
 ('blood_donors','Blood Donor Directory','रक्तदाता सूची','droplet','/modules/blood-donors',30),
 ('committees','Committees','समितिहरू','users','/committees',40);

-- =====================================================================
-- 14. MODULE: VOLUNTEER / DONOR SIGN-UP
-- =====================================================================
create type volunteer_status as enum ('pending','approved','rejected','inactive');
alter type committee_role add value if not exists 'volunteer';

create table skills (
  slug    text primary key,              -- firstaid, driving, hosp, paper, digital, teach, relief, counsel
  name_en text not null,
  name_ne text not null
);

create table volunteers (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid unique references profiles(id),
  full_name     text not null,
  phone         text not null check (phone ~ '^\+?[0-9]{7,15}$'),
  ward_id       int not null references wards(id),
  availability  text not null default 'anytime' check (availability in ('anytime','weekends','weekdays','evenings')),
  note          text,
  is_blood_donor boolean not null default false,       -- also has a row in blood_donors
  status        volunteer_status not null default 'pending',
  committee_id  uuid references committees(id),        -- auto: ward committee, else palika committee
  approved_by   uuid references profiles(id),
  approved_at   timestamptz,
  created_at    timestamptz not null default now()
);
create table volunteer_skills (
  volunteer_id uuid references volunteers(id) on delete cascade,
  skill        text references skills(slug),
  primary key (volunteer_id, skill)
);

-- On approval, add the volunteer to their committee as a 'volunteer' member
create or replace function volunteer_on_approve() returns trigger language plpgsql as $$
begin
  if new.status = 'approved' and old.status is distinct from 'approved' then
    insert into committee_members (committee_id, user_id, full_name, phone, role)
    values (new.committee_id, new.user_id, new.full_name, new.phone, 'volunteer');
    new.approved_at := now(); new.approved_by := auth.uid();
  end if;
  return new;
end $$;
create trigger trg_volunteer_approve before update of status on volunteers
  for each row execute function volunteer_on_approve();

-- =====================================================================
-- 15. MODULE: HELP DESK (direct messages to committee members + tags)
-- =====================================================================
create type office_type    as enum ('hospital','malpot','ward','dao','transport','nea','water','school','other');
create type help_urgency   as enum ('normal','urgent','emergency');
create type help_status    as enum ('new','in_progress','resolved','closed');

create table help_requests (
  id              uuid primary key default gen_random_uuid(),
  tracking_code   text unique not null default ('HR-' || to_char(now(),'YYMMDD') || '-' || substr(md5(random()::text),1,5)),
  office_type     office_type not null,
  office_name     text,                                   -- "Bir Hospital, emergency ward"
  ward_id         int not null references wards(id),
  description     text not null check (char_length(description) between 10 and 4000),
  urgency         help_urgency not null default 'normal',
  to_member_id    uuid not null references committee_members(id),   -- who the citizen asked for help
  committee_id    uuid not null references committees(id),
  status          help_status not null default 'new',
  is_anonymous    boolean not null default false,
  sender_id       uuid references profiles(id),
  sender_name     text,
  sender_phone    text,
  created_at      timestamptz not null default now(),
  resolved_at     timestamptz
);
create index on help_requests (committee_id, status, created_at desc);
create index on help_requests (to_member_id, status);

create table help_request_tags (            -- @mentions: everyone here is notified
  request_id uuid references help_requests(id) on delete cascade,
  member_id  uuid references committee_members(id),
  tagged_by  uuid references profiles(id),
  tagged_at  timestamptz not null default now(),
  primary key (request_id, member_id)
);

create table help_messages (                 -- the conversation thread
  id          bigserial primary key,
  request_id  uuid not null references help_requests(id) on delete cascade,
  author_id   uuid references profiles(id),
  author_side text not null check (author_side in ('citizen','member')),
  body        text not null check (char_length(body) between 1 and 4000),
  attachment_path text,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index on help_messages (request_id, created_at);

create table notifications (                 -- in-app + push queue (FCM / SMS worker reads this)
  id         bigserial primary key,
  user_id    uuid not null references profiles(id) on delete cascade,
  kind       text not null,                  -- help_new, help_tagged, help_reply, volunteer_new ...
  ref_id     uuid,
  title      text not null,
  body       text,
  read_at    timestamptz,
  created_at timestamptz not null default now()
);
create index on notifications (user_id, read_at, created_at desc);

-- Notify the chosen member on a new request, and each tagged member
create or replace function help_notify_new() returns trigger language plpgsql as $$
begin
  insert into notifications (user_id, kind, ref_id, title, body)
  select m.user_id, 'help_new', new.id, 'New help request ' || new.tracking_code, left(new.description,140)
  from committee_members m where m.id = new.to_member_id and m.user_id is not null;
  return new;
end $$;
create trigger trg_help_new after insert on help_requests for each row execute function help_notify_new();

create or replace function help_notify_tag() returns trigger language plpgsql as $$
begin
  insert into notifications (user_id, kind, ref_id, title)
  select m.user_id, 'help_tagged', new.request_id, 'You were tagged in a help request'
  from committee_members m where m.id = new.member_id and m.user_id is not null;
  return new;
end $$;
create trigger trg_help_tag after insert on help_request_tags for each row execute function help_notify_tag();

-- RLS: sender sees own requests; the chosen member, tagged members, the committee and super admins see the rest
alter table volunteers        enable row level security;
alter table help_requests     enable row level security;
alter table help_request_tags enable row level security;
alter table help_messages     enable row level security;
alter table notifications     enable row level security;

create policy vol_insert on volunteers for insert to anon, authenticated with check (status = 'pending');
create policy vol_self   on volunteers for select using (user_id = auth.uid());
create policy vol_staff  on volunteers for all using (has_role('super_admin') or
  committee_id in (select committee_id from user_roles where user_id = auth.uid()));

create or replace function can_see_help(r uuid) returns boolean language sql stable security definer set search_path=public as $$
  select has_role('super_admin') or exists (
    select 1 from help_requests h where h.id = r and (
      h.sender_id = auth.uid()
      or h.committee_id in (select committee_id from user_roles where user_id = auth.uid())
      or exists (select 1 from committee_members m where m.id = h.to_member_id and m.user_id = auth.uid())
      or exists (select 1 from help_request_tags tg join committee_members m on m.id = tg.member_id
                 where tg.request_id = h.id and m.user_id = auth.uid())));
$$;
create policy help_insert on help_requests for insert to anon, authenticated with check (true);
create policy help_read   on help_requests for select using (can_see_help(id));
create policy help_upd    on help_requests for update using (can_see_help(id) and sender_id is distinct from auth.uid());
create policy tag_rw      on help_request_tags for all using (can_see_help(request_id)) with check (can_see_help(request_id));
create policy msg_read    on help_messages for select using (can_see_help(request_id));
create policy msg_write   on help_messages for insert with check (can_see_help(request_id));
create policy notif_own   on notifications for all using (user_id = auth.uid());

alter publication supabase_realtime add table help_requests, help_messages, help_request_tags, notifications, volunteers;

insert into skills values
 ('firstaid','First aid','प्राथमिक उपचार'),('driving','Driving / ambulance','सवारी चालक'),
 ('hosp','Hospital help desk','अस्पताल सहयोग'),('paper','Paperwork / legal help','कागजात / कानुनी सहयोग'),
 ('digital','Digital / IT','डिजिटल / आईटी'),('teach','Teaching','शिक्षण'),
 ('relief','Disaster relief','विपद् उद्धार'),('counsel','Counselling','परामर्श');
insert into modules (key,name_en,name_ne,icon,route,sort) values
 ('help_desk','Help desk','सहायता अनुरोध','message-circle','/help',15),
 ('volunteers','Become a donor / volunteer','रक्तदाता / स्वयंसेवक बन्नुहोस्','user-plus','/modules/join',35);
