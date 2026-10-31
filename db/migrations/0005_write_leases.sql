-- Up Migration
-- M4-3: 레이어별 작성 lease (INK-06, 04 §4). 같은 레이어를 두 기기(세션)에서 동시에 쓰지 않는다.
-- 쓰기마다 갱신되고 TTL이 지나면 소멸한다. 다른 기기가 쓰려면 명시적 인계(takeover)가 필요하다.
-- 교사 첨삭(TEACHER)과 학생 풀이(STUDENT)는 레이어가 다르므로 서로 lease를 공유하지 않는다.
create table document_write_leases (
  id                 uuid primary key default gen_random_uuid(),
  academy_id         uuid not null references academies (id),
  document_id        uuid not null,
  layer_id           uuid not null,
  holder_kind        text not null check (holder_kind in ('MEMBER', 'STUDENT')),
  -- MEMBER: auth_sessions.id, STUDENT: device_sessions.id. 같은 세션(기기)이면 같은 작성자다.
  holder_session_id  uuid not null,
  holder_label       text not null,
  device_id          uuid,
  acquired_at        timestamptz not null default now(),
  renewed_at         timestamptz not null default now(),
  expires_at         timestamptz not null,
  revision           bigint not null default 0,
  unique (academy_id, id),
  unique (document_id, layer_id),
  -- lease는 일시적 상태다. 문서·레이어·기기가 지워지면 함께 사라진다.
  foreign key (academy_id, document_id) references ink_documents (academy_id, id) on delete cascade,
  foreign key (document_id, layer_id) references ink_layers (document_id, id) on delete cascade,
  foreign key (academy_id, device_id) references devices (academy_id, id) on delete cascade
);
create index document_write_leases_device_idx on document_write_leases (device_id);
create index document_write_leases_session_idx on document_write_leases (holder_session_id);

alter table document_write_leases enable row level security;
create policy document_write_leases_tenant on document_write_leases for all to chakchak_app
  using (academy_id = (select app_academy_id())) with check (academy_id = (select app_academy_id()));

-- Down Migration
drop table if exists document_write_leases;
