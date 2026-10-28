-- Up Migration
-- 기기 계정과 학생 할당 (ADR-006). 학생 로그인·입장 코드를 없애고, 태블릿은 기기 계정으로 로그인한 뒤
-- 강사가 PC에서 학생을 인(할당)/아웃(해제)한다. 태블릿 화면은 현재 활성 할당의 학생을 따른다.

create table devices (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  name                      text not null,
  login_id                  text not null,
  password_hash             text not null,
  status                    text not null default 'ACTIVE' check (status in ('ACTIVE', 'INACTIVE')),
  last_seen_at              timestamptz,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (academy_id, id),
  unique (academy_id, name),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);
-- 기기 로그인 화면에는 학원 선택이 없으므로 아이디는 전체에서 유일하다.
create unique index devices_login_id_uq on devices (lower(login_id));
create index devices_created_by_idx on devices (created_by_membership_id);

create table device_sessions (
  id            uuid primary key default gen_random_uuid(),
  device_id     uuid not null references devices (id),
  token_hash    text not null unique,
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  last_seen_at  timestamptz not null default now(),
  user_agent    text,
  created_at    timestamptz not null default now()
);
create index device_sessions_device_idx on device_sessions (device_id);

-- 학생 할당 이력. released_at이 비어 있는 행이 '현재 할당'이며 기기당·학생당 하나만 가능하다.
create table device_assignments (
  id                          uuid primary key default gen_random_uuid(),
  academy_id                  uuid not null references academies (id),
  device_id                   uuid not null,
  student_id                  uuid not null,
  session_id                  uuid,
  assigned_by_membership_id   uuid,
  assigned_at                 timestamptz not null default now(),
  released_at                 timestamptz,
  released_by_membership_id   uuid,
  release_reason              text check (release_reason is null or release_reason in ('LESSON_END', 'REASSIGNED', 'DEVICE_DISABLED')),
  unique (academy_id, id),
  foreign key (academy_id, device_id) references devices (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, assigned_by_membership_id) references memberships (academy_id, id),
  foreign key (academy_id, released_by_membership_id) references memberships (academy_id, id),
  check ((released_at is null) = (release_reason is null))
);
create unique index device_assignments_active_device_uq on device_assignments (device_id) where released_at is null;
create unique index device_assignments_active_student_uq on device_assignments (student_id) where released_at is null;
create index device_assignments_student_idx on device_assignments (academy_id, student_id, assigned_at);
create index device_assignments_session_idx on device_assignments (session_id);
create index device_assignments_assigned_by_idx on device_assignments (assigned_by_membership_id);
create index device_assignments_released_by_idx on device_assignments (released_by_membership_id);

create trigger devices_set_updated_at before update on devices for each row execute function set_updated_at();

-- RLS: devices·device_assignments는 AUTH 컨텍스트(기기 로그인·세션 확인) 또는 현재 학원. device_sessions는 AUTH만.
alter table devices enable row level security;
create policy devices_auth on devices for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH') with check ((select app_actor_kind()) = 'AUTH');
create policy devices_tenant on devices for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));

alter table device_sessions enable row level security;
create policy device_sessions_auth on device_sessions for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH') with check ((select app_actor_kind()) = 'AUTH');

alter table device_assignments enable row level security;
create policy device_assignments_auth on device_assignments for select to chakchak_app
  using ((select app_actor_kind()) = 'AUTH');
create policy device_assignments_tenant on device_assignments for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));

-- 학생 입장 토큰은 더 이상 쓰지 않는다.
drop table if exists student_access_sessions;

-- Down Migration
create table student_access_sessions (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  student_id                uuid not null,
  token_hash                text not null unique,
  expires_at                timestamptz not null,
  revoked_at                timestamptz,
  device_id                 text,
  last_seen_at              timestamptz,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);
alter table student_access_sessions enable row level security;
create policy student_access_auth on student_access_sessions for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH') with check ((select app_actor_kind()) = 'AUTH');
create policy student_access_tenant on student_access_sessions for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));
drop table if exists device_assignments;
drop table if exists device_sessions;
drop table if exists devices;
