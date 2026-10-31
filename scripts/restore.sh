#!/usr/bin/env bash
# 착착 복원 (OPS-01). 기본은 **별도 DB 이름**에 복원해 운영 DB를 건드리지 않고 일관성을 확인한다.
#   scripts/restore.sh <백업 디렉터리> [대상 DB 이름=chakchak_restore_check] [--objects]
# --objects 를 주면 manifest의 객체도 버킷에 올린다 (빠지거나 내용이 다른 것만).
# 대상 DB가 운영 DB(chakchak)이면 사용자가 명시적으로 이름을 적어야 하며, 기존 데이터는 덮어써진다.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
SRC="${1:?백업 디렉터리를 지정하세요}"
TARGET_DB="${2:-chakchak_restore_check}"
WITH_OBJECTS="${3:-}"
ADMIN_URL="${DATABASE_URL_MIGRATOR%/*}/postgres"
TARGET_URL="${DATABASE_URL_MIGRATOR%/*}/$TARGET_DB"
echo "== 대상 DB: $TARGET_DB"
if [ "$TARGET_DB" != "chakchak" ]; then
  # DB 생성은 슈퍼유저 권한이 필요하다. 로컬은 docker compose의 postgres 컨테이너 슈퍼유저를 쓴다
  if docker compose ps postgres >/dev/null 2>&1; then
    docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -q \
      -c "DROP DATABASE IF EXISTS \"$TARGET_DB\"" -c "CREATE DATABASE \"$TARGET_DB\" OWNER chakchak_migrator"
  else
    psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$TARGET_DB\"" -c "CREATE DATABASE \"$TARGET_DB\" OWNER chakchak_migrator" || {
      echo "DB를 만들 권한이 없습니다. 슈퍼유저로 CREATE DATABASE \"$TARGET_DB\" OWNER chakchak_migrator 를 실행한 뒤 다시 시도하세요"; exit 1; }
  fi
fi
echo "== pg_restore $SRC/db.dump → $TARGET_DB"
pg_restore --no-owner --no-privileges --clean --if-exists --dbname="$TARGET_URL" "$SRC/db.dump" 2> >(grep -v "does not exist, skipping" >&2 || true)
echo "== 복원된 DB 요약"
psql "$TARGET_URL" -At -c "
select 'academies', count(*) from academies union all
select 'block_versions', count(*) from block_versions union all
select 'block_units', count(*) from block_units union all
select 'ink_documents', count(*) from ink_documents union all
select 'ink_operations', count(*) from ink_operations union all
select 'answer_keys', count(*) from answer_keys union all
select 'assets(READY)', count(*) from assets where status='READY' union all
select 'attempts', count(*) from attempts union all
select 'help_requests', count(*) from help_requests;"
echo "== 자산 행 ↔ 백업 객체 대조"
psql "$TARGET_URL" -At -c "select object_key from assets where status='READY' and object_key is not null" | sort > "$SRC/.assets-in-db.txt"
node -e "const m=require('$(cd "$SRC" && pwd)/manifest.json');console.log(m.objects.map(o=>o.key).sort().join('\n'))" > "$SRC/.objects-in-backup.txt"
MISSING=$(comm -23 "$SRC/.assets-in-db.txt" "$SRC/.objects-in-backup.txt" | wc -l | tr -d ' ')
echo "READY 자산 중 백업 객체가 없는 것: $MISSING"
if [ "$WITH_OBJECTS" = "--objects" ]; then
  echo "== 객체 복원(빠진·다른 것만)"
  pnpm -s --filter @chakchak/api exec tsx --env-file-if-exists=../../.env src/ops/objects.ts restore "$(cd "$SRC" && pwd)"
fi
echo "== 버킷 대조"
pnpm -s --filter @chakchak/api exec tsx --env-file-if-exists=../../.env src/ops/objects.ts verify "$(cd "$SRC" && pwd)"
[ "$MISSING" = "0" ] && echo "복원 확인 통과" || { echo "복원 확인 실패: 자산 객체 누락"; exit 1; }
