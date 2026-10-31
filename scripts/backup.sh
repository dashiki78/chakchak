#!/usr/bin/env bash
# 착착 로컬 백업 (04 §8, OPS-01): DB 덤프 + private 객체 저장소를 한 디렉터리에 받는다.
#   scripts/backup.sh [대상 디렉터리]   (기본 backups/<UTC 시각>)
# 순서: 객체 먼저, DB 나중. 업로드는 DB에 자산 행이 생긴 뒤 완료 처리되므로 이 순서가 '이미지 없는 자산 행'을 피한다.
# 요구: .env(DATABASE_URL_MIGRATOR·S3_*), pg_dump 17(로컬 또는 docker compose의 postgres).
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
OUT="${1:-backups/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
echo "== 객체 저장소 → $OUT/objects"
pnpm -s --filter @chakchak/api exec tsx --env-file-if-exists=../../.env src/ops/objects.ts backup "$(cd "$OUT" && pwd)"
echo "== DB 덤프 → $OUT/db.dump (custom format, 학원 데이터 전체)"
if command -v pg_dump >/dev/null 2>&1; then
  pg_dump --format=custom --no-owner --no-privileges --file="$OUT/db.dump" "$DATABASE_URL_MIGRATOR"
else
  docker compose exec -T postgres pg_dump --format=custom --no-owner --no-privileges -U postgres chakchak > "$OUT/db.dump"
fi
cat > "$OUT/README.txt" <<TXT
착착 백업 $(date -u +%Y-%m-%dT%H:%M:%SZ)
- db.dump: pg_dump custom format (pg_restore로 복원)
- objects/, manifest.json: private 버킷 '$S3_BUCKET' 전체 객체와 sha256
복원: scripts/restore.sh $OUT [대상 DB 이름]
TXT
echo "완료: $OUT"
ls -la "$OUT"
