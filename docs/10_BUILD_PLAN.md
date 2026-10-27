# 10. 구현 계획 (M0·M1 상세, M2~M6 개요)

작성일 2026-10-27. 08의 마일스톤 체크리스트를 **실제로 어떻게 만들지** 적은 실행 계획이다. 08은 완료 여부를 기록하는 문서이고, 이 문서는 기술 선택·순서·완료 조건을 적는 문서다. 명세를 바꾸는 결정은 09의 ADR로 남긴다.

## 1. 현재 상태와 전제

- 저장소에는 문서와 참고 HTML만 있다. 코드·git 이력이 없다.
- 로컬 도구는 확인했다. Node 22.14.0, pnpm 10.6.5, Docker 28.0.4(Compose v2.34), psql 17.5, git 2.39.1. Docker 데몬은 M0 시작 시 켜야 한다.
- 사용자 확정 조건(09 A절)과 CLAUDE.md의 제품 조건은 바꾸지 않는다.
- 펜 태블릿 실기기는 아직 없다. 펜 관련 항목은 마우스 검증과 실기기 미검증을 구분해 기록한다.

## 2. 기술 스택과 버전 고정

04의 기본안을 채택한다. 아래 버전은 2026-10-27 npm 레지스트리에서 확인한 최신 안정판이다. **M0에서 실제 설치·타입체크·테스트 실행으로 상호 호환을 확인한 뒤 lockfile에 고정**하고, 어긋나는 조합은 ADR로 조정한다.

| 영역 | 패키지 | 확인 버전 | 비고 |
|---|---|---|---|
| 언어 | typescript | 5.9.3 (고정) | 최신 7.0.2는 typescript-eslint 미지원(6.1 미만만). ADR-003 |
| 서버 | fastify | 5.12.7 | Node ≥22.12 요구 충족 |
| 서버 | @fastify/websocket, @fastify/cookie, @fastify/multipart, @fastify/cors, @fastify/static | 11.3.4 / 11.1.5 / 10.1.6 / 11.3.1 / 10.1.8 | |
| DB | pg | 8.23.1 | 트랜잭션 로컬 tenant 컨텍스트 |
| 마이그레이션 | node-pg-migrate | 9.0.0 | SQL 파일 기반으로 사용. 순서 번호·체크섬 기록 |
| 검증 | zod | 4.6.7 | contracts 패키지에서 요청·응답·이벤트 스키마 공유 |
| 비밀번호 | argon2 | 0.45.1 | 로컬 계정 해시 |
| 객체 저장 | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner | 3.1157.0 | MinIO에 S3 호환 접속, 짧은 presigned URL |
| 프런트 | react, react-dom | 19.3.1 | |
| 프런트 | react-router | 8.5.0 | |
| 빌드 | vite, @vitejs/plugin-react | 8.3.5 / 6.1.2 | Node ≥22.12 요구 충족 |
| PDF | pdfjs-dist | 6.4.299 | 참고 HTML에 내장된 엔진과 같은 버전. worker를 정적 에셋으로 번들 |
| 테스트 | vitest | 5.0.5 | 단위·통합 |
| 테스트 | @playwright/test | 1.64.1 | 브라우저 E2E, 두 브라우저 컨텍스트로 다중 사용자 검증 |
| 로그 | pino | 10.4.0 | fastify 내장 로거. 사용자 자료 본문은 기록하지 않음 |
| 실행 | tsx | 4.23.15 | 개발 서버·스크립트 |

로컬 인프라: Docker Compose로 PostgreSQL 17.6과 RustFS 1.0.4를 띄운다. MinIO 공개 이미지는 받을 수 없어 교체했다(ADR-002).

## 3. 저장소 구조

pnpm 워크스페이스. 04의 구조를 그대로 따른다.

```
apps/web                 React + Vite. 크롭 작업실, 정답 캔버스, 학생 화면
apps/api                 Fastify. 인증, HTTP API, (M4) WebSocket, 도메인 명령
packages/contracts       zod 스키마, 오류 코드, 이벤트 타입. web/api가 공유
packages/domain          상태 전이·정책 규칙. 순수 함수, DB 의존 없음
packages/ink             획 모델, 좌표 변환, 지우기/undo 연산, 스냅샷
db/migrations            번호가 붙은 SQL. 스키마·제약·RLS·인덱스
db/seed                  개발 시드 (학원 2, 교사 2, 학생 6, 예시 PDF)
apps/api/test            API+DB 통합 (앱 런타임 DB 역할로 실행, ADR-003)
tests/e2e                Playwright
docs                     요구사항·ADR·운영 노트
```

공통 설정: 루트 tsconfig(strict), eslint+prettier, `pnpm -r typecheck / test / lint`. CI는 로컬 명령과 동일한 스크립트만 호출한다.

## 4. 데이터·보안 기반 설계 (M0에서 확정)

### 4.1 DB 역할

| 역할 | 용도 | 권한 |
|---|---|---|
| `chakchak_migrator` | 마이그레이션·시드 | 스키마 소유자. 앱 런타임에서 사용 금지 |
| `chakchak_app` | API 런타임 | 테이블 DML만. NOBYPASSRLS, 비소유. FORCE ROW LEVEL SECURITY 적용 테이블 접근 |

Compose 초기화 SQL에서 두 역할을 만든다. `.env.example`에는 `DATABASE_URL_APP`, `DATABASE_URL_MIGRATOR` 이름과 설명만 적는다.

### 4.2 tenant 컨텍스트

- 모든 요청은 `withTenantTx(ctx, fn)` 하나로 DB에 접근한다. 트랜잭션 시작 직후 `SET LOCAL app.academy_id`, `app.actor_kind`, `app.actor_id`를 설정한다. 트랜잭션이 끝나면 자동 해제되므로 풀 재사용 시 이전 학원 컨텍스트가 남지 않는다.
- RLS 정책은 `academy_id = current_setting('app.academy_id', true)::uuid`를 기본으로 하고, 컨텍스트가 비어 있으면 어떤 행도 보이지 않는다.
- 학생 행 접근은 RLS 외에 API 계층에서 담당 수업·배정 여부를 추가 검증한다(04 §6).
- AUTH-04(풀 재사용 누출)는 통합 테스트에서 같은 풀로 학원 A·B 요청을 번갈아 실행해 확인한다.

### 4.3 인증

- 교사·원장: email+password(argon2). 로그인 성공 시 서버 세션 행을 만들고 HttpOnly·SameSite=Lax 쿠키로 세션 ID를 전달한다. 세션 행에 만료·철회 시각을 둔다.
- CSRF: 변경 요청에 `X-Requested-With` 헤더 필수 + Origin 검사. 쿠키만으로는 변경 요청이 통과하지 않는다.
- 학생: 강사가 발급한 학생별 입장 토큰(무작위 32바이트, DB에는 해시만). `POST /student-access/redeem`으로 학생 세션 쿠키를 발급한다. 토큰은 만료·철회 가능. 개발 시드가 학생 6명분 토큰을 출력한다.
- 역할 전환 UI는 만들지 않는다. 개발 편의는 시드 계정 목록을 README에 적는 것으로 대신한다.

### 4.4 자산 파이프라인

```
POST /assets/upload-intents  → 종류·크기(PDF 80MB) 검증, UPLOADING 행 생성, presigned PUT URL(5분)
클라이언트 PUT → MinIO private bucket
POST /assets/:id/complete    → 서버가 HEAD로 존재·크기 확인, 스트리밍 sha256, PDF 매직 바이트 확인 → READY 또는 FAILED
GET  /assets/:id/access      → 권한 재검증 후 presigned GET URL(2분)
```

학생에게는 배정된 crop asset만 access를 허용한다. PDF 원본과 정답 이미지는 교사·원장만 접근한다.

### 4.5 M1 스키마 범위

05의 모델 중 M1에서 실제로 쓰는 테이블을 첫 마이그레이션에 넣는다. 나머지는 해당 마일스톤에서 추가한다.

- 주체: academies, users, memberships, auth_sessions, students, student_access_sessions
- 수업(시드 배정용 최소): classes, class_teachers, class_enrollments, lesson_sessions, session_students, student_plans, plan_blocks
- 콘텐츠: assets, textbooks, textbook_versions, problem_sources, block_templates, block_versions, block_units, unit_problems, answer_keys
- 필기(정답용): ink_documents, ink_layers, ink_operations
- 수행(학생 읽기 범위용 최소): block_executions, unit_executions, attempts
- 공통: command_receipts, audit_events

05 §6의 unique·partial unique·학원 교차 FK(복합 FK)를 이 마이그레이션에서 함께 만든다. 모든 학원 소유 테이블에 RLS를 켜고 FORCE한다.

## 5. M0 작업 순서

| # | 작업 | 완료 조건 |
|---|---|---|
| 0-1 | `git init`, .gitignore, 문서 변경 첫 커밋 | 커밋 1건 |
| 0-2 | pnpm 워크스페이스, 루트 tsconfig/eslint/prettier, 빈 apps/packages 골격 | `pnpm install` 성공, `pnpm -r typecheck` 통과 |
| 0-3 | Docker Compose: postgres17 + minio, 역할 생성 init SQL, `.env.example` | `docker compose up -d` 후 두 역할로 psql 접속 확인, MinIO 버킷 생성 |
| 0-4 | node-pg-migrate 설정, 마이그레이션 명령(`pnpm db:migrate`) | 빈 마이그레이션 실행·롤백 확인 |
| 0-5 | 첫 마이그레이션: §4.5 테이블, 제약, RLS, 인덱스 | 마이그레이션 성공, `chakchak_app`으로 컨텍스트 없이 SELECT 시 0행 |
| 0-6 | api 골격: fastify, pino, 오류 응답 형식(code·한국어 message·requestId·retryable), 헬스체크 | `GET /api/v1/health` 응답 |
| 0-7 | `withTenantTx`와 AUTH-04 통합 테스트 | 테스트 통과 |
| 0-8 | 인증: 로그인/로그아웃, 세션, CSRF, 학생 토큰 redeem | 통합 테스트: 교사 로그인, 타 학원 리소스 403/404, 학생 redeem |
| 0-9 | 시드: 학원 2, 원장 2, 교사 2, 학생 6, 수업 1, 직접 제작 예시 PDF 2개 | `pnpm db:seed` 반복 실행 가능(멱등) |
| 0-10 | web 골격: Vite, 라우터, 로그인 화면, API 클라이언트, 저장 상태 표시 컴포넌트 | 브라우저에서 로그인 후 빈 교재함 표시 |
| 0-11 | README 실행 절차 갱신, 08 M0 체크 갱신 | 새 환경에서 README대로 실행 가능 |

M0 완료 기준(08): 새 환경에서 문서대로 설치·마이그레이션·시드를 실행하고 web/API를 켠다.

## 6. M1 작업 순서

각 작업은 API·DB·UI·테스트를 함께 닫는다. UI만 먼저 만들지 않는다.

| # | 작업 | API | UI | 테스트 |
|---|---|---|---|---|
| 1-1 | 자산 업로드 의도·완료 | upload-intents, complete, access | 업로드 진행·실패 상태 | 크기 초과, 비PDF, 암호 PDF(FAILED), 타 학원 access 거부 |
| 1-2 | 교재·버전 등록, 교재함 | POST /textbooks, /textbooks/:id/versions, GET /textbooks | `/teacher/materials` | 재로그인 후 목록 복원 |
| 1-3 | PDF 렌더 엔진 | 없음 | pdfjs worker 번들, 페이지 지연 렌더, 확대·회전, 렌더 토큰으로 오래된 결과 폐기 | PDF-01, PDF-04(단위 테스트: 렌더 토큰) |
| 1-4 | 영역 선택 | 없음 | 반대 방향 드래그, 경계 클램프, 이동, 모서리 조절. 정규화 rect 계산은 packages/ink | PDF-02, PDF-03 단위 테스트 |
| 1-5 | 크롭 저장 | POST /blocks/crops (cropAssetId 포함) | Enter/저장 동일, 입력창 Enter 제외, 저장 후 같은 페이지 유지, 미리보기 추가, 자동 이름 | PDF-05(연속 10개), 서버: 버전 소유·READY·pageIndex 범위 검증 |
| 1-6 | 손글씨 정답 캔버스 | PUT /block-versions/:id/units/:unitId/answer, POST /ink/:id/operations, GET /ink/:id/snapshot | 펜·지우개(획 단위)·undo, 자동 임시 저장, 저장 상태 표시 | packages/ink 단위 테스트, 서버 ACK 후에만 ‘서버 저장됨’ |
| 1-7 | 초안/게시 | POST /block-versions/:id/publish, GET /blocks | `/teacher/blocks` 검색·필터, 정답 누락 경고, ‘강사 직접 확인’ 예외 | BLK-01, BLK-02(게시 후 수정 → 새 버전) |
| 1-8 | 시드 배정과 학생 화면 | GET /me/current-activity, GET /units/:executionId/answer | `/learn/:sessionId` 문제 이미지 표시(필기는 M2) | GRADE-01(채점 전 answer 403 ANSWER_NOT_AVAILABLE), AUTH-02, 학생 DTO에 정답 ID·PDF URL 없음 |
| 1-9 | 재시작·복원 | 없음 | 없음 | 통합: API 재시작 후 블록·정답 ops 조회 일치. E2E: 새 브라우저 컨텍스트 로그인 후 보관함 복원 |
| 1-10 | 문서 갱신 | | | README 실행법, 08 M1 체크와 검증 결과, 07 §6 보고 템플릿 작성 |

M1 통과 조건(08): PDF-01~06, BLK-01~03 중 구현 범위, GRADE-01, AUTH-01/02. 학생 라이브 필기는 M2임을 명시한다.

### 6.1 크롭 좌표 규칙

- 저장값: pageIndex(0-based), rotation(0/90/180/270), rect(x,y,width,height ∈ [0,1], 회전된 페이지 좌상단 기준), 교재 버전 ID, crop asset ID.
- packages/ink에 `rotatedRectToPdfPoints(rect, rotation, pageWidthPt, pageHeightPt)` 순수 함수를 두고 왕복 변환 테스트를 작성한다. 미리보기 캔버스 크기와 무관하게 같은 결과가 나와야 한다(PDF-03).
- 클라이언트가 렌더한 크롭 이미지를 asset으로 올리고 서버는 좌표·소유·상태를 검증한다. 서버 측 재크롭은 하지 않는다(ADR로 기록, M3 이후 필요 시 재검토).

### 6.2 정답 ink 문서

- `ink_documents.purpose = ANSWER`, 레이어 하나(ANSWER). 획 operation을 HTTP로 100~250ms 묶음 전송하고 서버 커밋 후 ACK(serverSeq, accepted IDs)를 돌려준다. WebSocket은 M4에서 같은 계약으로 추가한다.
- 게시 시 answer_keys.answer_version에 해당 시점 latest_seq를 고정한다. 게시 후 획 추가는 새 블록 버전을 만든다.
- 학생은 이 문서를 구독할 수 없다. 정답 조회는 `/units/:executionId/answer`가 상태를 확인한 뒤 스냅샷 이미지 또는 ops를 돌려준다.

## 7. 테스트 전략

| 층 | 도구 | 실행 조건 | 대상 |
|---|---|---|---|
| 단위 | vitest | DB 없음 | packages/domain 상태 전이, packages/ink 좌표·지우기·undo, contracts 스키마 |
| 통합 | vitest + 실제 Postgres/MinIO | Compose 실행 중, `chakchak_app` 역할로 접속 | 인증, RLS·tenant 누출, 자산 파이프라인, 크롭·게시·정답 차단, 멱등성, 재시작 복원 |
| E2E | Playwright | web+api 실행 중 | 교사 로그인→업로드→크롭 3개→정답→게시→재접속 복원, 학생 화면 |

fixture는 07 §3대로 학원 2개, 교사 2명, 학생 6명이다. 관리자 역할로 통과한 테스트는 통과로 세지 않는다. 테스트 ID(PDF-01 등)를 테스트 이름에 넣어 08 체크와 대응시킨다.

## 8. 리스크와 미검증 항목

- **TypeScript 7 호환**: 판정 완료. typescript-eslint가 미지원이라 5.9.3으로 고정했다(ADR-003).
- **pdfjs worker 번들**: Vite에서 worker 경로가 어긋나면 렌더가 조용히 실패한다. M1 1-3에서 버전 일치와 로드 실패 오류 UX를 함께 확인한다.
- **PDF.js 렌더 메모리**: 80MB·수백 페이지 PDF에서 페이지 캔버스를 모두 보관하지 않도록 LRU로 제한한다. 실제 크기는 M1에서 측정해 03의 기본값을 조정한다.
- **암호 PDF 판정**: 서버는 PDF 본문을 렌더하지 않으므로 암호 여부를 매직 바이트로 알 수 없다. 클라이언트 렌더 실패 시 FAILED 사유를 서버에 기록하는 보조 API를 둔다.
- **펜 실기기**: iPad/Android 펜 검증은 M2 이후 기기 확보 시까지 미검증으로 남긴다.
- **Docker 데몬**: 개발 시작 전에 켜야 한다. compose의 healthcheck가 준비 완료를 기다린다.

## 9. M2~M6 개요

08의 체크리스트를 그대로 따른다. 여기서는 M1에서 미리 깔아 두는 기반만 적는다.

- **M2 학생 필기**: M1의 ink 문서·operation·ACK 구조를 STUDENT 레이어와 `purpose = ATTEMPT`에 재사용한다. IndexedDB outbox 추가.
- **M3 수업 편성**: plan_blocks 정책 열거형(05)과 block_units 공통 인터페이스를 M1 스키마에 이미 포함한다.
- **M4 실시간**: HTTP ops 계약을 WebSocket envelope(06 §4)으로 그대로 옮긴다. 인메모리 registry 단일 프로세스.
- **M5 대체학습**: problem_sources.stable_problem_id를 M1부터 저장해 노출 이력의 기준을 만들어 둔다.
- **M6 원장·보고**: audit_events와 learning_events를 M1부터 기록한다.

## 10. 완료 보고 방식

각 마일스톤 종료 시 07 §6 템플릿으로 보고하고 08의 진행 기록 표에 한 줄을 추가한다. 통과하지 않은 테스트 ID는 ‘미검증’ 또는 ‘실패(원인)’로 적고 완료로 표시하지 않는다.
