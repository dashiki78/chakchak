# 착착 · CHAKCHAK

학생마다 맞춤으로, 수업은 막힘없이.

착착은 수학학원의 개별수업을 위한 웹 서비스다. 강사가 재사용 가능한 학습 블록으로 학생별 수업을 미리 구성하고, 학생은 태블릿에 문제를 풀며, 강사는 풀이와 질문을 실시간으로 보고 개입한다. 개입을 기다리는 동안에는 이미 학습한 범위의 새로운 문제를 배정한다. 원장은 PC에서 수업 진행과 개입 현황을 확인한다.

첫 적용 학원은 느낌표수학학원이다. 장기적으로 다른 학원에도 판매할 수 있도록 학원별 데이터를 분리한다. 결제·마케팅·문제 판매 플랫폼은 초기 범위가 아니다.

## 현재 구현 상태 (2026-10-27)

**M0 완료.** 저장소·실행 기반이 갖춰졌다. 실제로 동작하는 것은 다음과 같다.

- Docker의 PostgreSQL 17 + RustFS(S3 호환 private 저장소), 두 개의 DB 역할(마이그레이션용·런타임용) 분리
- 32개 테이블의 초기 스키마, 학원 교차 참조를 막는 복합 FK, 전 테이블 RLS
- Fastify API: 오류 응답 규격, 교사·원장 로그인(쿠키 세션), CSRF 검사, 학생 입장 토큰 교환, 역할 가드
- 개발 시드: 가상 학원 2곳, 계정 4개, 학생 8명, 오늘 수업, 학생 입장 토큰
- React 웹: 로그인 화면, 역할별 라우팅, 저장 상태 표시 컴포넌트
- 통합 테스트 13개(앱 런타임 DB 역할로 실행): tenant 컨텍스트 누출 없음(AUTH-04), 타 학원 거부(AUTH-01 일부), 세션 철회(AUTH-03 일부), CSRF

**아직 없는 것**: PDF 업로드·크롭, 손글씨 정답, 블록 보관함, 학생 문제 화면, 실시간 동기화. 교재함·보관함·학생 화면은 자리만 있는 placeholder다. M1부터 구현한다. 자세한 진행 상태는 `docs/08_IMPLEMENTATION_PLAN.md`.

## 실행 방법

### 요구 사항 (확인한 버전)

| 도구 | 버전 |
|---|---|
| Node.js | 22.14 이상 (22.12 이상 필요) |
| pnpm | 10.6 |
| Docker Desktop (Compose v2) | 28.0 |

### 1. 설치

```bash
pnpm install
cp .env.example .env
```

`.env`의 비어 있는 값을 채운다. 로컬 개발이라면 아무 무작위 문자열이면 된다. `DATABASE_URL_*`의 `<...>` 자리에는 위에서 정한 비밀번호를 넣는다. `SESSION_SECRET`은 32자 이상.

```bash
# 예: 무작위 값 생성
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

### 2. DB·저장소 시작

```bash
docker compose up -d --wait
```

Postgres는 호스트 5433 포트(로컬 Homebrew Postgres와 충돌 방지), RustFS는 9000(API)·9001(콘솔)에 뜬다. 최초 기동 시 `db/init/01_roles.sh`가 두 DB 역할을 만든다. 비밀번호를 바꾸려면 볼륨을 지우고 다시 만들어야 한다(`docker compose down -v`).

### 3. 마이그레이션과 시드

```bash
pnpm db:migrate     # chakchak_migrator 역할로 db/migrations/*.sql 적용
pnpm db:seed        # 개발 시드. 여러 번 실행 가능. 계정·학생 입장 토큰을 출력한다
```

### 4. 개발 서버

```bash
pnpm dev            # API :3000 + 웹 :5173 (웹이 /api를 API로 프록시)
```

브라우저에서 http://localhost:5173 을 연다.

### 로컬 데모 계정

비밀번호는 모두 `chakchak-dev-1234` (`SEED_PASSWORD`로 변경 가능).

| 학원 | 원장 | 강사 |
|---|---|---|
| 느낌표수학학원 (데모) | director-a@chakchak.local | teacher-a@chakchak.local |
| 두번째학원 (분리 검증) | director-b@chakchak.local | teacher-b@chakchak.local |

학생은 `pnpm db:seed`가 출력한 입장 코드로 들어간다. 코드는 30일 유효하며 시드를 다시 실행하면 사용하지 않은 코드는 철회되고 새로 발급된다.

### 태블릿 접속

같은 Wi-Fi에서 PC의 IP로 접속한다(예: `http://192.168.0.10:5173`). `.env`의 `WEB_ORIGIN`에 그 주소를 쉼표로 추가해야 CORS·CSRF 검사를 통과한다. HTTPS가 아니므로 iPad에서 일부 기능(클립보드 등)이 제한될 수 있다.

## 테스트

```bash
pnpm typecheck                              # 전체 타입 검사
pnpm lint                                   # eslint
pnpm test                                   # 단위 테스트 (DB 불필요)
pnpm -F @chakchak/api test:integration      # 통합 테스트 (docker compose 실행 중이어야 함)
```

통합 테스트는 `chakchak_app` 역할로 접속해 RLS가 실제로 적용된 상태에서 검증한다. 관리자 역할로 통과한 결과는 통과로 세지 않는다. 테스트 fixture는 `@test.chakchak.local` 이메일과 고정 UUID 학원을 쓰며 끝나면 지운다.

## 저장소 구조

```
apps/web                 React + Vite. 화면
apps/api                 Fastify. 인증, HTTP API, 도메인 명령. test/에 통합 테스트
packages/contracts       zod 스키마, 오류 코드 (web/api 공유)
packages/domain          상태 전이·정책 규칙 (순수 함수)
packages/ink             획 모델, 좌표 변환
db/migrations            번호가 붙은 SQL (node-pg-migrate)
db/init                  Docker 최초 기동 시 DB 역할 생성
docs                     요구사항·설계·ADR·구현 계획
reference                초기 HTML 프로토타입 (UX 참고용, 상용 코드 아님)
```

## 읽는 순서

| 문서 | 목적 |
|---|---|
| `CLAUDE.md` | 에이전트 작업 원칙, 절대 바꾸면 안 되는 요구사항 |
| `docs/01_PRODUCT.md` | 사용자·목표·범위·요구사항 |
| `docs/02_WORKFLOWS.md` | 블록별 진행, 질문·대체학습·복귀 상태 전이 |
| `docs/03_UX.md` | 강사·학생·원장 화면, PDF 크롭·필기 UX |
| `docs/04_ARCHITECTURE.md` | 기술 기본안, 저장·동기화·접근권한 |
| `docs/05_DATA_MODEL.md` | 데이터 관계, 버전·학습 이력·분리 기준 |
| `docs/06_API_REALTIME.md` | API·이벤트·멱등성 계약 |
| `docs/07_ACCEPTANCE.md` | 완료 판정·테스트·현장 시범 기준 |
| `docs/08_IMPLEMENTATION_PLAN.md` | 구현 순서와 단계별 완료 조건, 진행 기록 |
| `docs/09_DECISIONS.md` | 확정사항·가정·ADR |
| `docs/10_BUILD_PLAN.md` | 기술 스택·버전, M0·M1 작업 순서, 테스트 전략 |
| `reference/README.md` | 기존 HTML의 활용 범위와 한계 |

## 가장 중요한 구분

- **블록 템플릿**: 여러 수업에서 재사용하는 자료·활동 정의.
- **학생별 수업계획**: 특정 날짜의 특정 학생에게 배치한 블록 버전과 진행 규칙.
- **실제 수행 기록**: 해당 학생의 풀이·자가채점·질문·개입·복귀 기록.

같은 블록을 여러 학생에게 배정해도 풀이와 결과는 절대 섞이지 않는다.

## 최신 요구사항이 우선한다

원래의 ‘종이 교재를 보고 태블릿에 풀이’ 계획은 **PDF에서 문제를 잘라 태블릿에 표시하고, 문제 위에 직접 필기**하는 방식으로 변경됐다. 프린트·교재 범위도 PDF/이미지로 표시할 수 있어야 한다. 종이 사용은 부가 선택이며 필수 의존성이 아니다.

HTML의 고정 6단계는 초기 시연에만 해당한다. 실제 수업은 4종 블록의 자유로운 조합이다. 학생 질문에 텍스트 입력을 요구하지 않는다. 대체학습은 지난번 문제의 재풀이가 아니라 **이미 배운 내용의 아직 풀지 않은 새 문제**다.

데모 데이터는 가상 학생과 직접 제작한 수학 문제로 구성한다. 실제 학원 교재·학생 데이터를 저장소에 커밋하지 않는다.
