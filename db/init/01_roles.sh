#!/bin/bash
# 컨테이너 최초 초기화 시 1회 실행. 두 역할을 분리한다 (04 §6, CLAUDE.md).
#  - chakchak_migrator: 스키마 소유자. 마이그레이션·시드 전용. 앱 런타임에서 사용 금지.
#  - chakchak_app: API 런타임. DML만. RLS 우회 불가, 비소유.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-SQL
  CREATE ROLE chakchak_migrator LOGIN PASSWORD '${PG_MIGRATOR_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  CREATE ROLE chakchak_app       LOGIN PASSWORD '${PG_APP_PASSWORD}'      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

  -- public 스키마는 migrator가 소유. app은 USAGE만.
  ALTER SCHEMA public OWNER TO chakchak_migrator;
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO chakchak_app;

  -- migrator가 앞으로 만들 테이블·시퀀스에 app의 DML 권한을 자동 부여.
  ALTER DEFAULT PRIVILEGES FOR ROLE chakchak_migrator IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO chakchak_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE chakchak_migrator IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO chakchak_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE chakchak_migrator IN SCHEMA public
    GRANT EXECUTE ON FUNCTIONS TO chakchak_app;
SQL
