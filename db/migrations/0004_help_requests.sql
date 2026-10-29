-- Up Migration
-- M4-2: 도움 요청(02 §6)과 실제 지도 구간(05 §4). 요청·읽음·지도 시작·해결은 서로 다른 시각이다(02 §8).

create table help_requests (
  id                           uuid primary key default gen_random_uuid(),
  academy_id                   uuid not null references academies (id),
  session_id                   uuid not null,
  student_id                   uuid not null,
  block_execution_id           uuid not null,
  unit_execution_id            uuid,
  attempt_id                   uuid,
  request_kind                 text not null check (request_kind in ('HELP', 'REVIEW')),
  label                        text not null,
  context_snapshot             jsonb not null default '{}'::jsonb,
  status                       text not null default 'OPEN' check (status in ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE', 'RESOLVED', 'CANCELED')),
  created_by_actor_kind        text not null check (created_by_actor_kind in ('STUDENT', 'MEMBER', 'SYSTEM')),
  requested_at                 timestamptz not null default now(),
  acknowledged_at              timestamptz,
  acknowledged_by_membership_id uuid,
  promised_at                  timestamptz,
  service_started_at           timestamptz,
  resolved_at                  timestamptz,
  resolved_by_membership_id    uuid,
  resolution                   text,
  canceled_at                  timestamptz,
  revision                     bigint not null default 0,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, block_execution_id) references block_executions (academy_id, id),
  foreign key (academy_id, unit_execution_id) references unit_executions (academy_id, id),
  foreign key (academy_id, attempt_id) references attempts (academy_id, id),
  foreign key (academy_id, acknowledged_by_membership_id) references memberships (academy_id, id),
  foreign key (academy_id, resolved_by_membership_id) references memberships (academy_id, id)
);
-- 같은 학생·같은 단위(또는 단위 없는 블록)의 활성 요청은 하나 (HELP-01)
create unique index help_requests_active_unit_uq on help_requests (student_id, unit_execution_id)
  where status in ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE') and unit_execution_id is not null;
create unique index help_requests_active_block_uq on help_requests (student_id, block_execution_id)
  where status in ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE') and unit_execution_id is null;
create index help_requests_queue_idx on help_requests (academy_id, session_id, status, requested_at);
create index help_requests_student_idx on help_requests (academy_id, student_id, requested_at);
create index help_requests_block_idx on help_requests (block_execution_id);
create index help_requests_unit_idx on help_requests (unit_execution_id);
create index help_requests_attempt_idx on help_requests (attempt_id);
create index help_requests_ack_by_idx on help_requests (acknowledged_by_membership_id);
create index help_requests_resolved_by_idx on help_requests (resolved_by_membership_id);

create table teaching_interventions (
  id                      uuid primary key default gen_random_uuid(),
  academy_id              uuid not null references academies (id),
  session_id              uuid not null,
  teacher_membership_id   uuid not null,
  student_id              uuid not null,
  help_request_id         uuid,
  started_at              timestamptz not null default now(),
  ended_at                timestamptz,
  result                  text check (result is null or result in ('RESOLVED', 'CONTINUE', 'SWITCHED', 'DEFERRED')),
  note                    text,
  created_at              timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, teacher_membership_id) references memberships (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, help_request_id) references help_requests (academy_id, id),
  check ((ended_at is null) = (result is null))
);
-- 강사당 열린 지도 하나
create unique index teaching_interventions_open_uq on teaching_interventions (teacher_membership_id) where ended_at is null;
create index teaching_interventions_session_idx on teaching_interventions (academy_id, session_id, started_at);
create index teaching_interventions_student_idx on teaching_interventions (academy_id, student_id, started_at);
create index teaching_interventions_request_idx on teaching_interventions (help_request_id);

create trigger help_requests_set_updated_at before update on help_requests for each row execute function set_updated_at();

alter table help_requests enable row level security;
create policy help_requests_tenant on help_requests for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));
alter table teaching_interventions enable row level security;
create policy teaching_interventions_tenant on teaching_interventions for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));

-- Down Migration
drop table if exists teaching_interventions;
drop table if exists help_requests;
