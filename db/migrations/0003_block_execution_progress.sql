-- Up Migration
-- M3-2: 단위가 없는 블록(개념 설명·동영상)의 진행 정보. 동영상은 마지막 재생 지점·실패 여부를 여기에 둔다.
alter table block_executions add column progress jsonb not null default '{}'::jsonb;

-- Down Migration
alter table block_executions drop column progress;
