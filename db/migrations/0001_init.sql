-- Up Migration
-- 착착 초기 스키마 (M1 범위). 근거: docs/05_DATA_MODEL.md, docs/10_BUILD_PLAN.md §4.
--
-- 원칙
--  * 모든 학원 소유 테이블은 academy_id NOT NULL + unique(academy_id, id).
--    테이블 간 참조는 (academy_id, x_id) 복합 FK로 학원 교차 참조를 DB에서 막는다.
--  * RLS: 학원 소유 테이블은 app.academy_id 세션 변수와 일치하는 행만 보인다.
--    런타임 역할 chakchak_app은 비소유·NOBYPASSRLS이므로 항상 정책을 적용받는다.
--    마이그레이션 역할 chakchak_migrator는 테이블 소유자라 정책을 적용받지 않는다(FORCE 미사용).
--  * 인증 테이블(users, auth_sessions, memberships, student_access_sessions)은
--    로그인 중 학원 컨텍스트가 없으므로 app.actor_kind = 'AUTH' 컨텍스트에서만 추가로 열린다.
--  * 시각은 timestamptz(UTC). 수업 날짜는 학원 시간대 기준 date.
--  * 열거형은 text + CHECK. 값은 docs/02, docs/05를 따른다.

-- ---------------------------------------------------------------------------
-- 세션 컨텍스트 헬퍼. 컨텍스트가 비어 있으면 NULL → 어떤 행과도 일치하지 않는다.
-- ---------------------------------------------------------------------------
create function app_academy_id() returns uuid
language sql stable parallel safe as $$
  select nullif(current_setting('app.academy_id', true), '')::uuid
$$;

create function app_actor_kind() returns text
language sql stable parallel safe as $$
  select nullif(current_setting('app.actor_kind', true), '')
$$;

create function app_actor_id() returns uuid
language sql stable parallel safe as $$
  select nullif(current_setting('app.actor_id', true), '')::uuid
$$;

create function set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end
$$;

-- ---------------------------------------------------------------------------
-- 1. 주체
-- ---------------------------------------------------------------------------
create table academies (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  timezone    text not null default 'Asia/Seoul',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  password_hash text not null,
  display_name  text not null,
  status        text not null default 'ACTIVE' check (status in ('ACTIVE', 'DISABLED')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index users_email_lower_uq on users (lower(email));

create table memberships (
  id          uuid primary key default gen_random_uuid(),
  academy_id  uuid not null references academies (id),
  user_id     uuid not null references users (id),
  role        text not null check (role in ('DIRECTOR', 'TEACHER')),
  status      text not null default 'ACTIVE' check (status in ('ACTIVE', 'DISABLED')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (academy_id, user_id),
  unique (academy_id, id)
);
create index memberships_user_id_idx on memberships (user_id);

-- 교사·원장 로그인 세션. 세션은 하나의 membership(=학원)에 묶인다.
create table auth_sessions (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references users (id),
  membership_id  uuid not null references memberships (id),
  token_hash     text not null unique,
  expires_at     timestamptz not null,
  revoked_at     timestamptz,
  last_seen_at   timestamptz not null default now(),
  user_agent     text,
  created_at     timestamptz not null default now()
);
create index auth_sessions_user_id_idx on auth_sessions (user_id);
create index auth_sessions_membership_id_idx on auth_sessions (membership_id);

create table students (
  id            uuid primary key default gen_random_uuid(),
  academy_id    uuid not null references academies (id),
  display_name  text not null,
  grade         text,
  status        text not null default 'ACTIVE' check (status in ('ACTIVE', 'INACTIVE')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (academy_id, id)
);

-- 학생별 단기 입장 자격증명. 토큰 원문은 저장하지 않는다.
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
create index student_access_sessions_student_idx on student_access_sessions (academy_id, student_id);

-- ---------------------------------------------------------------------------
-- 2. 수업 (M1에서는 시드 배정용 최소 구조)
-- ---------------------------------------------------------------------------
create table classes (
  id          uuid primary key default gen_random_uuid(),
  academy_id  uuid not null references academies (id),
  name        text not null,
  class_type  text not null default 'INDIVIDUAL' check (class_type in ('INDIVIDUAL', 'LECTURE')),
  capacity    int check (capacity is null or capacity > 0),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (academy_id, id)
);

create table class_teachers (
  id             uuid primary key default gen_random_uuid(),
  academy_id     uuid not null references academies (id),
  class_id       uuid not null,
  membership_id  uuid not null,
  starts_on      date,
  ends_on        date,
  created_at     timestamptz not null default now(),
  unique (class_id, membership_id),
  foreign key (academy_id, class_id) references classes (academy_id, id),
  foreign key (academy_id, membership_id) references memberships (academy_id, id)
);
create index class_teachers_membership_idx on class_teachers (academy_id, membership_id);

create table class_enrollments (
  id          uuid primary key default gen_random_uuid(),
  academy_id  uuid not null references academies (id),
  class_id    uuid not null,
  student_id  uuid not null,
  starts_on   date,
  ends_on     date,
  created_at  timestamptz not null default now(),
  unique (class_id, student_id),
  foreign key (academy_id, class_id) references classes (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id)
);
create index class_enrollments_student_idx on class_enrollments (academy_id, student_id);

create table lesson_sessions (
  id                     uuid primary key default gen_random_uuid(),
  academy_id             uuid not null references academies (id),
  class_id               uuid not null,
  teacher_membership_id  uuid not null,
  local_date             date not null,
  starts_at              timestamptz not null,
  duration_minutes       int not null default 120 check (duration_minutes > 0),
  status                 text not null default 'SCHEDULED' check (status in ('SCHEDULED', 'LIVE', 'ENDED')),
  revision               bigint not null default 0,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, class_id) references classes (academy_id, id),
  foreign key (academy_id, teacher_membership_id) references memberships (academy_id, id)
);
create index lesson_sessions_class_date_idx on lesson_sessions (academy_id, class_id, local_date);
create index lesson_sessions_teacher_idx on lesson_sessions (academy_id, teacher_membership_id, local_date);

create table session_students (
  id          uuid primary key default gen_random_uuid(),
  academy_id  uuid not null references academies (id),
  session_id  uuid not null,
  student_id  uuid not null,
  attendance  text not null default 'EXPECTED' check (attendance in ('EXPECTED', 'PRESENT', 'ABSENT')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (session_id, student_id),
  unique (academy_id, id),
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id)
);
create index session_students_student_idx on session_students (academy_id, student_id);

create table student_plans (
  id                  uuid primary key default gen_random_uuid(),
  academy_id          uuid not null references academies (id),
  session_student_id  uuid not null unique,
  feedback_manual     text,
  required_goal       text,
  optional_goal       text,
  start_activity      text,
  status              text not null default 'DRAFT' check (status in ('DRAFT', 'PUBLISHED')),
  revision            bigint not null default 0,
  published_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_student_id) references session_students (academy_id, id)
);

-- ---------------------------------------------------------------------------
-- 3. 콘텐츠와 버전
-- ---------------------------------------------------------------------------
create table assets (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  kind                      text not null check (kind in ('TEXTBOOK_PDF', 'PROBLEM_CROP', 'ANSWER_IMAGE', 'VIDEO', 'INK_SNAPSHOT')),
  object_key                text not null unique,
  mime                      text not null,
  size_bytes                bigint not null check (size_bytes >= 0),
  sha256                    text,
  status                    text not null default 'UPLOADING' check (status in ('UPLOADING', 'READY', 'FAILED')),
  failure_reason            text,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);
create index assets_academy_status_idx on assets (academy_id, status);

create table textbooks (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  title                     text not null,
  grade                     text,
  subject                   text,
  edition_label             text,
  created_by_membership_id  uuid,
  archived_at               timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);

create table textbook_versions (
  id                   uuid primary key default gen_random_uuid(),
  academy_id           uuid not null references academies (id),
  textbook_id          uuid not null,
  source_pdf_asset_id  uuid not null,
  version              int not null check (version > 0),
  page_count           int check (page_count is null or page_count > 0),
  immutable_at         timestamptz,
  created_at           timestamptz not null default now(),
  unique (textbook_id, version),
  unique (academy_id, id),
  foreign key (academy_id, textbook_id) references textbooks (academy_id, id),
  foreign key (academy_id, source_pdf_asset_id) references assets (academy_id, id)
);
create index textbook_versions_asset_idx on textbook_versions (academy_id, source_pdf_asset_id);

-- 문항 원본. stable_problem_id는 학생 노출 이력의 기준(05 §3).
create table problem_sources (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  stable_problem_id         uuid not null default gen_random_uuid(),
  textbook_version_id       uuid,
  page_index                int check (page_index is null or page_index >= 0),
  printed_page_label        text,
  rotation                  smallint not null default 0 check (rotation in (0, 90, 180, 270)),
  crop_rect                 jsonb,
  crop_asset_id             uuid,
  content_fingerprint       text,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  unique (academy_id, stable_problem_id),
  unique (academy_id, id),
  foreign key (academy_id, textbook_version_id) references textbook_versions (academy_id, id),
  foreign key (academy_id, crop_asset_id) references assets (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id),
  check (
    crop_rect is null or (
      jsonb_typeof(crop_rect -> 'x') = 'number' and jsonb_typeof(crop_rect -> 'y') = 'number'
      and jsonb_typeof(crop_rect -> 'width') = 'number' and jsonb_typeof(crop_rect -> 'height') = 'number'
      and (crop_rect ->> 'x')::numeric >= 0 and (crop_rect ->> 'y')::numeric >= 0
      and (crop_rect ->> 'width')::numeric > 0 and (crop_rect ->> 'height')::numeric > 0
      and (crop_rect ->> 'x')::numeric + (crop_rect ->> 'width')::numeric <= 1
      and (crop_rect ->> 'y')::numeric + (crop_rect ->> 'height')::numeric <= 1
    )
  )
);
create index problem_sources_version_page_idx on problem_sources (academy_id, textbook_version_id, page_index);

create table block_templates (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  kind                      text not null check (kind in ('CONCEPT', 'VIDEO', 'SINGLE_PROBLEM', 'INDEPENDENT_SET')),
  title                     text not null,
  archived_at               timestamptz,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id)
);
create index block_templates_kind_idx on block_templates (academy_id, kind) where archived_at is null;

create table block_versions (
  id                        uuid primary key default gen_random_uuid(),
  academy_id                uuid not null references academies (id),
  template_id               uuid not null,
  version                   int not null check (version > 0),
  title_snapshot            text not null,
  config                    jsonb not null default '{}'::jsonb,
  status                    text not null default 'DRAFT' check (status in ('DRAFT', 'PUBLISHED')),
  published_at              timestamptz,
  revision                  bigint not null default 0,
  created_by_membership_id  uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (template_id, version),
  unique (academy_id, id),
  foreign key (academy_id, template_id) references block_templates (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id),
  check ((status = 'PUBLISHED') = (published_at is not null))
);
create index block_versions_template_idx on block_versions (academy_id, template_id);
create index block_versions_status_idx on block_versions (academy_id, status);

-- 학생이 실제로 다루는 화면·채점 단위.
create table block_units (
  id                   uuid primary key default gen_random_uuid(),
  academy_id           uuid not null references academies (id),
  block_version_id     uuid not null,
  ordinal              int not null check (ordinal >= 0),
  label                text not null,
  unit_kind            text not null check (unit_kind in ('PROBLEM', 'PAGE', 'GROUP')),
  background_asset_id  uuid,
  logical_width        int not null check (logical_width > 0),
  logical_height       int not null check (logical_height > 0),
  answer_mode          text not null default 'HANDWRITTEN' check (answer_mode in ('HANDWRITTEN', 'TEACHER_DIRECT')),
  created_at           timestamptz not null default now(),
  unique (block_version_id, ordinal),
  unique (academy_id, id),
  foreign key (academy_id, block_version_id) references block_versions (academy_id, id),
  foreign key (academy_id, background_asset_id) references assets (academy_id, id)
);

create table unit_problems (
  id                 uuid primary key default gen_random_uuid(),
  academy_id         uuid not null references academies (id),
  unit_id            uuid not null,
  problem_source_id  uuid not null,
  ordinal            int not null check (ordinal >= 0),
  unique (unit_id, ordinal),
  foreign key (academy_id, unit_id) references block_units (academy_id, id),
  foreign key (academy_id, problem_source_id) references problem_sources (academy_id, id)
);
create index unit_problems_source_idx on unit_problems (academy_id, problem_source_id);

-- ---------------------------------------------------------------------------
-- 4. 필기 문서 (정답용·풀이용 공통 구조)
-- ---------------------------------------------------------------------------
create table ink_documents (
  id                   uuid primary key default gen_random_uuid(),
  academy_id           uuid not null references academies (id),
  purpose              text not null check (purpose in ('ANSWER', 'ATTEMPT')),
  logical_width        int not null check (logical_width > 0),
  logical_height       int not null check (logical_height > 0),
  background_asset_id  uuid,
  latest_seq           bigint not null default 0,
  snapshot_seq         bigint not null default 0,
  revision             bigint not null default 0,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, background_asset_id) references assets (academy_id, id)
);

create table ink_layers (
  id                   uuid primary key default gen_random_uuid(),
  academy_id           uuid not null references academies (id),
  document_id          uuid not null,
  layer_kind           text not null check (layer_kind in ('STUDENT', 'TEACHER', 'ANSWER')),
  owner_membership_id  uuid,
  owner_student_id     uuid,
  created_at           timestamptz not null default now(),
  unique (academy_id, id),
  unique (document_id, id),
  foreign key (academy_id, document_id) references ink_documents (academy_id, id),
  foreign key (academy_id, owner_membership_id) references memberships (academy_id, id),
  foreign key (academy_id, owner_student_id) references students (academy_id, id),
  check (
    (layer_kind = 'STUDENT' and owner_student_id is not null and owner_membership_id is null) or
    (layer_kind = 'TEACHER' and owner_membership_id is not null and owner_student_id is null) or
    (layer_kind = 'ANSWER'  and owner_student_id is null)
  )
);
create index ink_layers_document_idx on ink_layers (document_id);

create table ink_operations (
  academy_id      uuid not null references academies (id),
  document_id     uuid not null,
  server_seq      bigint not null,
  layer_id        uuid not null,
  operation_id    uuid not null,
  client_id       uuid not null,
  client_seq      bigint not null,
  operation_type  text not null check (operation_type in ('STROKE_ADD', 'STROKE_CHUNK', 'STROKE_END', 'STROKE_DELETE', 'STROKE_RESTORE')),
  stroke_id       uuid not null,
  chunk_index     int,
  payload         jsonb not null,
  received_at     timestamptz not null default now(),
  primary key (document_id, server_seq),
  unique (document_id, operation_id),
  unique (document_id, layer_id, client_id, client_seq),
  foreign key (academy_id, document_id) references ink_documents (academy_id, id),
  foreign key (document_id, layer_id) references ink_layers (document_id, id)
);

-- 단위별 정답. 손글씨 ink 문서 또는 보조 이미지. 게시 시 answer_version(=latest_seq) 고정.
create table answer_keys (
  id               uuid primary key default gen_random_uuid(),
  academy_id       uuid not null references academies (id),
  unit_id          uuid not null unique,
  ink_document_id  uuid,
  image_asset_id   uuid,
  status           text not null default 'EMPTY' check (status in ('EMPTY', 'DRAFT', 'FIXED')),
  answer_version   bigint,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  foreign key (academy_id, unit_id) references block_units (academy_id, id),
  foreign key (academy_id, ink_document_id) references ink_documents (academy_id, id),
  foreign key (academy_id, image_asset_id) references assets (academy_id, id),
  check (status = 'EMPTY' or ink_document_id is not null or image_asset_id is not null),
  check ((status = 'FIXED') = (answer_version is not null))
);

-- ---------------------------------------------------------------------------
-- 5. 계획 블록과 수행 (M1: 시드 배정 + 학생 읽기 범위)
-- ---------------------------------------------------------------------------
create table plan_blocks (
  id                  uuid primary key default gen_random_uuid(),
  academy_id          uuid not null references academies (id),
  plan_id             uuid not null,
  ordinal             int not null check (ordinal >= 0),
  block_version_id    uuid not null,
  selected_unit_ids   uuid[],
  estimated_minutes   int check (estimated_minutes is null or estimated_minutes >= 0),
  progression_policy  text not null default 'SELF_PROCEED' check (progression_policy in ('SELF_PROCEED', 'TEACHER_CHECK')),
  wrong_policy        text not null default 'ALLOW_REVISE' check (wrong_policy in ('ALLOW_REVISE', 'WAIT_TEACHER')),
  teacher_check_rule  text not null default 'NONE' check (teacher_check_rule in ('NONE', 'ON_WRONG', 'ALWAYS')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (plan_id, ordinal) deferrable initially immediate,
  unique (academy_id, id),
  foreign key (academy_id, plan_id) references student_plans (academy_id, id),
  foreign key (academy_id, block_version_id) references block_versions (academy_id, id)
);
create index plan_blocks_version_idx on plan_blocks (academy_id, block_version_id);

create table block_executions (
  id                  uuid primary key default gen_random_uuid(),
  academy_id          uuid not null references academies (id),
  session_student_id  uuid not null,
  plan_block_id       uuid not null,
  block_version_id    uuid not null,
  status              text not null default 'NOT_STARTED' check (status in ('NOT_STARTED', 'ACTIVE', 'COMPLETED', 'DEFERRED')),
  started_at          timestamptz,
  completed_at        timestamptz,
  revision            bigint not null default 0,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (session_student_id, plan_block_id),
  unique (academy_id, id),
  foreign key (academy_id, session_student_id) references session_students (academy_id, id),
  foreign key (academy_id, plan_block_id) references plan_blocks (academy_id, id),
  foreign key (academy_id, block_version_id) references block_versions (academy_id, id)
);

create table unit_executions (
  id                  uuid primary key default gen_random_uuid(),
  academy_id          uuid not null references academies (id),
  block_execution_id  uuid not null,
  block_unit_id       uuid not null,
  status              text not null default 'READY' check (status in ('READY', 'SOLVING', 'SELF_CHECK', 'REVISING', 'AWAITING_REVIEW', 'COMPLETED')),
  teacher_result      text not null default 'PENDING' check (teacher_result in ('PENDING', 'PASSED', 'RETRY', 'DEFERRED')),
  current_attempt_id  uuid,
  started_at          timestamptz,
  completed_at        timestamptz,
  revision            bigint not null default 0,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (block_execution_id, block_unit_id),
  unique (academy_id, id),
  foreign key (academy_id, block_execution_id) references block_executions (academy_id, id),
  foreign key (academy_id, block_unit_id) references block_units (academy_id, id)
);

create table attempts (
  id                       uuid primary key default gen_random_uuid(),
  academy_id               uuid not null references academies (id),
  unit_execution_id        uuid not null,
  attempt_no               int not null check (attempt_no > 0),
  ink_document_id          uuid,
  self_result              text check (self_result is null or self_result in ('CORRECT', 'INCORRECT')),
  teacher_result           text check (teacher_result is null or teacher_result in ('PASSED', 'RETRY', 'DEFERRED')),
  completion_requested_at  timestamptz,
  answer_revealed_at       timestamptz,
  self_checked_at          timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (unit_execution_id, attempt_no),
  unique (academy_id, id),
  foreign key (academy_id, unit_execution_id) references unit_executions (academy_id, id),
  foreign key (academy_id, ink_document_id) references ink_documents (academy_id, id)
);
alter table unit_executions
  add constraint unit_executions_current_attempt_fk
  foreign key (academy_id, current_attempt_id) references attempts (academy_id, id);

-- ---------------------------------------------------------------------------
-- 6. 명령 멱등성·감사·학습 이벤트
-- ---------------------------------------------------------------------------
create table command_receipts (
  id               uuid primary key default gen_random_uuid(),
  academy_id       uuid not null references academies (id),
  actor_kind       text not null check (actor_kind in ('MEMBER', 'STUDENT')),
  actor_id         uuid not null,
  idempotency_key  text not null,
  command_type     text not null,
  request_hash     text not null,
  status_code      int not null,
  response         jsonb not null,
  created_at       timestamptz not null default now(),
  unique (academy_id, actor_kind, actor_id, idempotency_key)
);

create table audit_events (
  id               bigint generated always as identity primary key,
  academy_id       uuid not null references academies (id),
  actor_kind       text not null check (actor_kind in ('MEMBER', 'STUDENT', 'SYSTEM')),
  actor_id         uuid,
  action           text not null,
  target_type      text not null,
  target_id        uuid,
  before_revision  bigint,
  after_revision   bigint,
  payload          jsonb,
  created_at       timestamptz not null default now()
);
create index audit_events_target_idx on audit_events (academy_id, target_type, target_id, created_at);

create table learning_events (
  id               bigint generated always as identity primary key,
  academy_id       uuid not null references academies (id),
  session_id       uuid not null,
  student_id       uuid,
  actor_kind       text not null check (actor_kind in ('MEMBER', 'STUDENT', 'SYSTEM')),
  actor_id         uuid,
  type             text not null,
  payload_version  int not null default 1,
  payload          jsonb not null default '{}'::jsonb,
  occurred_at      timestamptz not null,
  received_at      timestamptz not null default now(),
  idempotency_key  text,
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id)
);
create index learning_events_session_idx on learning_events (academy_id, session_id, student_id, occurred_at);
create index learning_events_student_idx on learning_events (academy_id, student_id, occurred_at);
create unique index learning_events_idem_uq on learning_events (academy_id, idempotency_key) where idempotency_key is not null;

-- ---------------------------------------------------------------------------
-- 6b. FK 참조 컬럼 인덱스 (unique/pk로 이미 선행 커버되지 않는 것만)
-- ---------------------------------------------------------------------------
create index assets_created_by_idx on assets (created_by_membership_id);
create index textbooks_created_by_idx on textbooks (created_by_membership_id);
create index problem_sources_crop_asset_idx on problem_sources (crop_asset_id);
create index problem_sources_created_by_idx on problem_sources (created_by_membership_id);
create index block_templates_created_by_idx on block_templates (created_by_membership_id);
create index block_versions_created_by_idx on block_versions (created_by_membership_id);
create index block_units_background_asset_idx on block_units (background_asset_id);
create index ink_documents_background_asset_idx on ink_documents (background_asset_id);
create index ink_layers_owner_membership_idx on ink_layers (owner_membership_id);
create index ink_layers_owner_student_idx on ink_layers (owner_student_id);
create index answer_keys_ink_document_idx on answer_keys (ink_document_id);
create index answer_keys_image_asset_idx on answer_keys (image_asset_id);
create index block_executions_plan_block_idx on block_executions (plan_block_id);
create index block_executions_block_version_idx on block_executions (block_version_id);
create index unit_executions_block_unit_idx on unit_executions (block_unit_id);
create index unit_executions_current_attempt_idx on unit_executions (current_attempt_id);
create index attempts_ink_document_idx on attempts (ink_document_id);
create index student_access_sessions_created_by_idx on student_access_sessions (created_by_membership_id);

-- ---------------------------------------------------------------------------
-- 7. updated_at 트리거
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'academies','users','memberships','students','classes','lesson_sessions','session_students','student_plans',
    'assets','textbooks','block_templates','block_versions','ink_documents','answer_keys','plan_blocks',
    'block_executions','unit_executions','attempts'
  ] loop
    execute format('create trigger %I_set_updated_at before update on %I for each row execute function set_updated_at()', t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 8. RLS
-- ---------------------------------------------------------------------------
-- 학원 소유 테이블: academy_id가 세션 컨텍스트와 일치해야 읽고 쓸 수 있다.
do $$
declare t text;
begin
  foreach t in array array[
    'students','classes','class_teachers','class_enrollments','lesson_sessions','session_students','student_plans',
    'assets','textbooks','textbook_versions','problem_sources','block_templates','block_versions','block_units',
    'unit_problems','ink_documents','ink_layers','ink_operations','answer_keys','plan_blocks','block_executions',
    'unit_executions','attempts','command_receipts','audit_events','learning_events'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy %I_tenant on %I for all to chakchak_app using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()))',
      t, t);
  end loop;
end $$;

-- academies: 현재 학원 행만. AUTH 컨텍스트에서는 로그인한 사용자의 소속 학원 목록 조회를 위해 전체 허용(읽기만).
alter table academies enable row level security;
create policy academies_tenant on academies for select to chakchak_app
  using (id = (select app_academy_id()) or (select app_actor_kind()) = 'AUTH');

-- users: AUTH 컨텍스트(로그인·세션 확인) 또는 현재 학원 구성원.
alter table users enable row level security;
create policy users_auth on users for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH')
  with check ((select app_actor_kind()) = 'AUTH');
create policy users_tenant_members on users for select to chakchak_app
  using (exists (select 1 from memberships m where m.user_id = users.id and m.academy_id = (select app_academy_id())));

-- memberships: AUTH 컨텍스트 또는 현재 학원.
alter table memberships enable row level security;
create policy memberships_auth on memberships for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH')
  with check ((select app_actor_kind()) = 'AUTH');
create policy memberships_tenant on memberships for select to chakchak_app
  using (academy_id = (select app_academy_id()));

-- auth_sessions: AUTH 컨텍스트에서만.
alter table auth_sessions enable row level security;
create policy auth_sessions_auth on auth_sessions for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH')
  with check ((select app_actor_kind()) = 'AUTH');

-- student_access_sessions: AUTH 컨텍스트(토큰 교환) 또는 현재 학원(교사 발급·철회).
alter table student_access_sessions enable row level security;
create policy student_access_auth on student_access_sessions for all to chakchak_app
  using ((select app_actor_kind()) = 'AUTH')
  with check ((select app_actor_kind()) = 'AUTH');
create policy student_access_tenant on student_access_sessions for all to chakchak_app
  using (academy_id = (select app_academy_id()))
  with check (academy_id = (select app_academy_id()));

-- Down Migration
drop table if exists learning_events, audit_events, command_receipts cascade;
alter table if exists unit_executions drop constraint if exists unit_executions_current_attempt_fk;
drop table if exists attempts, unit_executions, block_executions, plan_blocks cascade;
drop table if exists answer_keys, ink_operations, ink_layers, ink_documents cascade;
drop table if exists unit_problems, block_units, block_versions, block_templates, problem_sources, textbook_versions, textbooks, assets cascade;
drop table if exists student_plans, session_students, lesson_sessions, class_enrollments, class_teachers, classes cascade;
drop table if exists student_access_sessions, students, auth_sessions, memberships, users, academies cascade;
drop function if exists set_updated_at();
drop function if exists app_actor_id();
drop function if exists app_actor_kind();
drop function if exists app_academy_id();
