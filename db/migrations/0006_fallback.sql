-- Up Migration
-- M5: 사전 대체학습 (02 §7, 05 §4). 강사가 미리 지정한 기학습 범위 후보에서 학생이 아직 보지 않은 문제 단위를
-- 원자적으로 예약해 배정한다. 원래 과제·질문은 그대로 두고 resume_pointer로 복귀한다.

-- 수행은 계획 항목(plan_block) 또는 대체 배정(fallback_assignment) 중 정확히 하나에 속한다.
alter table block_executions alter column plan_block_id drop not null;
alter table block_executions add column fallback_assignment_id uuid;
create index block_executions_fallback_idx on block_executions (fallback_assignment_id);

-- 학생별 계획(또는 계획 항목)에 붙는 대체학습 규칙. MVP UI는 계획 전체 범위만 쓴다.
create table fallback_policies (
  id                 uuid primary key default gen_random_uuid(),
  academy_id         uuid not null references academies (id),
  plan_id            uuid,
  plan_block_id      uuid,
  trigger            text not null default 'ON_HELP_WAIT' check (trigger in ('ON_HELP_WAIT', 'MANUAL_ONLY')),
  auto_enabled       boolean not null default false,
  exhausted_behavior text not null default 'ALERT_AND_WAIT' check (exhausted_behavior in ('ALERT_AND_WAIT')),
  exhausted_at       timestamptz,
  revision           bigint not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, plan_id) references student_plans (academy_id, id),
  foreign key (academy_id, plan_block_id) references plan_blocks (academy_id, id),
  check ((plan_id is not null) <> (plan_block_id is not null))
);
create unique index fallback_policies_plan_uq on fallback_policies (plan_id) where plan_id is not null;
create unique index fallback_policies_block_uq on fallback_policies (plan_block_id) where plan_block_id is not null;

-- 순서 있는 후보. 강사가 ‘이미 학습한 범위’임을 명시적으로 확인한 것만 배정에 쓴다 (02 §7).
create table fallback_candidates (
  id                               uuid primary key default gen_random_uuid(),
  academy_id                       uuid not null references academies (id),
  policy_id                        uuid not null,
  block_version_id                 uuid not null,
  selected_unit_ids                uuid[],
  priority                         int not null check (priority >= 0),
  teacher_verified_prior_learning  boolean not null default false,
  range_tag                        text,
  created_at                       timestamptz not null default now(),
  unique (policy_id, priority) deferrable initially immediate,
  unique (academy_id, id),
  foreign key (academy_id, policy_id) references fallback_policies (academy_id, id) on delete cascade,
  foreign key (academy_id, block_version_id) references block_versions (academy_id, id)
);
create index fallback_candidates_version_idx on fallback_candidates (academy_id, block_version_id);

-- 대체 배정 하나 = 새 문제 단위 하나(NEW) 또는 중단한 대체 단위 이어 풀기(RESUME).
create table fallback_assignments (
  id                         uuid primary key default gen_random_uuid(),
  academy_id                 uuid not null references academies (id),
  session_student_id         uuid not null,
  policy_id                  uuid,
  candidate_id               uuid,
  kind                       text not null check (kind in ('NEW', 'RESUME')),
  -- 이어 풀기면 원래 배정의 수행을 재개한다
  resumes_assignment_id      uuid,
  origin_help_request_id     uuid,
  origin_block_execution_id  uuid,
  origin_unit_execution_id   uuid,
  resume_pointer             jsonb not null default '{}'::jsonb,
  chosen_block_version_id    uuid not null,
  chosen_unit_id             uuid not null,
  status                     text not null default 'RESERVED' check (status in ('RESERVED', 'ACTIVE', 'COMPLETED', 'PAUSED', 'RETURNED', 'CANCELED')),
  created_by_actor_kind      text not null check (created_by_actor_kind in ('MEMBER', 'SYSTEM')),
  created_by_membership_id   uuid,
  reserved_at                timestamptz not null default now(),
  rendered_at                timestamptz,
  started_at                 timestamptz,
  completed_at               timestamptz,
  paused_at                  timestamptz,
  returned_at                timestamptz,
  canceled_at                timestamptz,
  -- 복귀 명령: 강사가 보내고 학생 기기가 적용을 확인한다 (02 §7). 두 번 보내도 같은 commandId
  return_command_id          uuid,
  return_requested_at        timestamptz,
  return_applied_at          timestamptz,
  revision                   bigint not null default 0,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_student_id) references session_students (academy_id, id),
  -- 복합 FK라 on delete set null을 쓸 수 없다(academy_id까지 NULL이 된다). 후보를 지우기 전에 앱이 candidate_id를 비운다
  foreign key (academy_id, policy_id) references fallback_policies (academy_id, id),
  foreign key (academy_id, candidate_id) references fallback_candidates (academy_id, id),
  foreign key (academy_id, resumes_assignment_id) references fallback_assignments (academy_id, id),
  foreign key (academy_id, origin_help_request_id) references help_requests (academy_id, id),
  foreign key (academy_id, origin_block_execution_id) references block_executions (academy_id, id),
  foreign key (academy_id, origin_unit_execution_id) references unit_executions (academy_id, id),
  foreign key (academy_id, chosen_block_version_id) references block_versions (academy_id, id),
  foreign key (academy_id, chosen_unit_id) references block_units (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);
-- 학생당 진행 중인 대체 배정은 하나
create unique index fallback_assignments_active_uq on fallback_assignments (session_student_id) where status in ('RESERVED', 'ACTIVE');
create index fallback_assignments_student_idx on fallback_assignments (academy_id, session_student_id, created_at);
create index fallback_assignments_origin_help_idx on fallback_assignments (origin_help_request_id);
create index fallback_assignments_origin_unit_idx on fallback_assignments (origin_unit_execution_id);
create index fallback_assignments_origin_block_idx on fallback_assignments (origin_block_execution_id);
create index fallback_assignments_resumes_idx on fallback_assignments (resumes_assignment_id);
create index fallback_assignments_candidate_idx on fallback_assignments (candidate_id);
create index fallback_assignments_policy_idx on fallback_assignments (policy_id);
create index fallback_assignments_version_idx on fallback_assignments (chosen_block_version_id);
create index fallback_assignments_unit_idx on fallback_assignments (chosen_unit_id);
create index fallback_assignments_created_by_idx on fallback_assignments (created_by_membership_id);

alter table block_executions
  add constraint block_executions_fallback_fk foreign key (academy_id, fallback_assignment_id) references fallback_assignments (academy_id, id),
  add constraint block_executions_origin_ck check ((plan_block_id is not null) <> (fallback_assignment_id is not null));
create unique index block_executions_fallback_uq on block_executions (fallback_assignment_id) where fallback_assignment_id is not null;

-- 문제 예약: 같은 학생에게 같은 원본 문항(stable_problem_id)을 동시에 두 번 배정하지 않는다 (FALL-02).
create table problem_reservations (
  id                      uuid primary key default gen_random_uuid(),
  academy_id              uuid not null references academies (id),
  student_id              uuid not null,
  stable_problem_id       uuid not null,
  fallback_assignment_id  uuid not null,
  reserved_at             timestamptz not null default now(),
  released_at             timestamptz,
  release_reason          text check (release_reason is null or release_reason in ('CANCELED', 'EXPOSED')),
  unique (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, stable_problem_id) references problem_sources (academy_id, stable_problem_id),
  foreign key (academy_id, fallback_assignment_id) references fallback_assignments (academy_id, id),
  check ((released_at is null) = (release_reason is null))
);
create unique index problem_reservations_active_uq on problem_reservations (student_id, stable_problem_id) where released_at is null;
create index problem_reservations_assignment_idx on problem_reservations (fallback_assignment_id);

-- 노출 이력: 학생 기기가 문제를 실제로 표시했을 때부터. 취소로 지우지 않는다.
create table problem_exposures (
  id                  uuid primary key default gen_random_uuid(),
  academy_id          uuid not null references academies (id),
  student_id          uuid not null,
  stable_problem_id   uuid not null,
  source              text not null check (source in ('PLAN', 'FALLBACK')),
  unit_execution_id   uuid,
  first_rendered_at   timestamptz not null default now(),
  first_started_at    timestamptz,
  first_completed_at  timestamptz,
  unique (student_id, stable_problem_id),
  unique (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, stable_problem_id) references problem_sources (academy_id, stable_problem_id),
  foreign key (academy_id, unit_execution_id) references unit_executions (academy_id, id)
);
create index problem_exposures_unit_idx on problem_exposures (unit_execution_id);

do $$
declare t text;
begin
  foreach t in array array['fallback_policies', 'fallback_assignments'] loop
    execute format('create trigger %I_set_updated_at before update on %I for each row execute function set_updated_at()', t, t);
  end loop;
  foreach t in array array['fallback_policies', 'fallback_candidates', 'fallback_assignments', 'problem_reservations', 'problem_exposures'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy %I_tenant on %I for all to chakchak_app using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()))',
      t, t);
  end loop;
end $$;

-- Down Migration
-- 대체 수행(plan_block 없는 block_executions)과 그 하위 자료를 지운 뒤 테이블을 내린다.
update fallback_assignments set origin_block_execution_id = null, origin_unit_execution_id = null, origin_help_request_id = null;
drop table if exists problem_exposures;
drop table if exists problem_reservations;
create temp table _fb_units as select id from unit_executions where block_execution_id in (select id from block_executions where plan_block_id is null);
create temp table _fb_docs as select a.ink_document_id as id from attempts a where a.unit_execution_id in (select id from _fb_units) and a.ink_document_id is not null;
delete from teaching_interventions where help_request_id in (select id from help_requests where unit_execution_id in (select id from _fb_units) or block_execution_id in (select id from block_executions where plan_block_id is null));
delete from help_requests where unit_execution_id in (select id from _fb_units) or block_execution_id in (select id from block_executions where plan_block_id is null);
update unit_executions set current_attempt_id = null where id in (select id from _fb_units);
delete from attempts where unit_execution_id in (select id from _fb_units);
delete from unit_executions where id in (select id from _fb_units);
alter table block_executions drop constraint if exists block_executions_origin_ck;
alter table block_executions drop constraint if exists block_executions_fallback_fk;
drop index if exists block_executions_fallback_uq;
delete from block_executions where plan_block_id is null;
delete from document_write_leases where document_id in (select id from _fb_docs);
delete from ink_operations where document_id in (select id from _fb_docs);
delete from ink_layers where document_id in (select id from _fb_docs);
delete from ink_documents where id in (select id from _fb_docs);
drop table if exists fallback_assignments;
drop table if exists fallback_candidates;
drop table if exists fallback_policies;
drop table _fb_units;
drop table _fb_docs;
alter table block_executions drop column fallback_assignment_id;
alter table block_executions alter column plan_block_id set not null;
