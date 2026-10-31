-- Up Migration
-- M6: 종료 보고(학생별 수업 요약)와 원장 지원 요청(03 §9 '지원 필요 표시와 교사 확인 응답').

create table session_summaries (
  id                          uuid primary key default gen_random_uuid(),
  academy_id                  uuid not null references academies (id),
  session_student_id          uuid not null unique,
  completed_range             text,
  unresolved_notes            text,
  rpm_homework                text,
  next_start                  text,
  finalized_by_membership_id  uuid,
  finalized_at                timestamptz,
  revision                    bigint not null default 0,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_student_id) references session_students (academy_id, id),
  foreign key (academy_id, finalized_by_membership_id) references memberships (academy_id, id)
);
create index session_summaries_finalized_by_idx on session_summaries (finalized_by_membership_id);

create table support_requests (
  id                             uuid primary key default gen_random_uuid(),
  academy_id                     uuid not null references academies (id),
  session_id                     uuid not null,
  student_id                     uuid,
  note                           text,
  created_by_membership_id       uuid not null,
  created_at                     timestamptz not null default now(),
  acknowledged_by_membership_id  uuid,
  acknowledged_at                timestamptz,
  response                       text,
  revision                       bigint not null default 0,
  updated_at                     timestamptz not null default now(),
  unique (academy_id, id),
  foreign key (academy_id, session_id) references lesson_sessions (academy_id, id),
  foreign key (academy_id, student_id) references students (academy_id, id),
  foreign key (academy_id, created_by_membership_id) references memberships (academy_id, id),
  foreign key (academy_id, acknowledged_by_membership_id) references memberships (academy_id, id)
);
create index support_requests_session_idx on support_requests (academy_id, session_id, created_at);
create index support_requests_student_idx on support_requests (student_id);
create index support_requests_created_by_idx on support_requests (created_by_membership_id);
create index support_requests_ack_by_idx on support_requests (acknowledged_by_membership_id);

do $$
declare t text;
begin
  foreach t in array array['session_summaries', 'support_requests'] loop
    execute format('create trigger %I_set_updated_at before update on %I for each row execute function set_updated_at()', t, t);
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy %I_tenant on %I for all to chakchak_app using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()))',
      t, t);
  end loop;
end $$;

-- Down Migration
drop table if exists support_requests;
drop table if exists session_summaries;
