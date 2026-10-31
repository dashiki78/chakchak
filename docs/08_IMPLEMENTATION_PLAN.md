# 08. 구현 순서와 작업 목록

현재 상태: M0~M6 구현 완료(2026-10-31). 현장 시범(6명·120분 실기기)만 미실시 — docs/11_FIELD_TRIAL.md에 준비물·측정표. reference HTML은 완료 증빙이 아니다. 진행하며 `[ ]`를 실제 결과와 함께 갱신한다.

## M0. 저장소·실행 기반 — 완료 (2026-10-27)

- [x] 문서와 기존 코드를 읽고 최신 요구사항/구형 시연 동작 차이를 요약. → ADR-001, docs/10 §1
- [x] Node/패키지 관리/브라우저 대상 버전 확인, 의존성 선택·고정. → Node 22.14, pnpm 10.6, TypeScript 5.9.3(ADR-003), pnpm-lock.yaml
- [x] web/api/contracts/domain/ink 구조, formatter/typecheck/test 실행 준비. → `pnpm typecheck / lint / test` 통과
- [x] Docker 로컬 DB·private 저장소, `.env.example`, 비밀값 제외 설정. → Postgres 17.6 + RustFS 1.0.4(ADR-002). presigned PUT/GET·익명 거부·만료 확인
- [x] 마이그레이션 도구 선택, DB 런타임/관리 역할 분리. → node-pg-migrate 9, SQL 파일. chakchak_migrator(소유자) / chakchak_app(비소유·NOBYPASSRLS). 0001_init up/down 확인
- [x] 학원·계정·학생·담당 권한 골격과 개발용 시드. → 쿠키 세션·CSRF·학생 토큰, `pnpm db:seed` 멱등

완료 조건 충족: README대로 설치·마이그레이션·시드·web/API 기동 확인. 통합 테스트 13개 통과(`pnpm -F @chakchak/api test:integration`): tenant-context.test.ts(AUTH-04, AUTH-01 일부), auth.test.ts(AUTH-01/02/03 일부, CSRF).

## M1. PDF → 재사용 문제 블록 → 서버 복원 — 완료 (2026-10-28)

**첫 번째 사용 가능한 결과물.** UI만 먼저 만들지 않고 저장과 함께 완성한다.

- [x] 교사 인증과 private asset 업로드 의도/완료 검증. → upload-intents(종류·MIME·크기 한도) → presigned PUT(5분) → complete(존재·크기 일치·매직 넘버·sha256) → READY/FAILED. assets.test.ts
- [x] 교재 PDF 등록·재접속 후 교재함 복원. → 브라우저에서 pdf.js로 먼저 열어 암호·손상 판정 후 업로드, `/teacher/materials`. E2E 새 컨텍스트 복원, restart.test.ts
- [x] 페이지 이동·확대·회전·크롭 영역 이동/크기·연속 저장. → 렌더 토큰으로 오래된 렌더 폐기(PDF-04), LRU 6페이지, 반대 방향 드래그·경계 클램프·모서리 조절(geometry.test.ts), 같은 페이지 10개 연속(content.test.ts PDF-05), 브라우저에서 4개 연속·회전 90°+125% 크롭 확인
- [x] 원본 ID·페이지·rect·회전·이미지·교재 버전 연결. → problem_sources(stable_problem_id 포함)·block_units·unit_problems. 서버가 소유·READY·페이지 범위·이미지 재사용을 검증. ADR-004
- [x] 손글씨 정답 캔버스, 임시 저장, undo/지우개. → 논리 좌표 InkCanvas, 획 단위 지우개, undo/redo(DELETE/RESTORE op), 250ms 묶음 전송·ACK 후에만 ‘서버 저장됨’. 브라우저에서 획 5개 → undo·지우개 → 새로고침 후 2개 복원 확인. 실제 펜 기기 미검증
- [x] 초안/게시 버전, 정답 누락 검사, 블록 검색·재사용. → publish(BLK-01: 획 없으면 409+누락 unit, ‘강사 직접 확인’ 예외), answer_version=latest_seq 고정, 게시 후 획·제목 수정 차단, revise(BLK-02 새 버전·정답 복사), `/teacher/blocks` 검색·종류·상태·교재 필터
- [x] 개발 시드 수업에 최소 한 문제 배정과 학생 읽기 범위 마련. → `pnpm db:seed`가 예시 교재(직접 제작 3쪽 PDF)를 등록하고, 학원 A의 최신 게시 한 문제 블록을 오늘 수업의 미배정 학생에게 배정(src/db/assign.ts). 게시 블록이 없으면 건너뛰고 안내
- [x] 학생 문제 asset 접근, 채점 전 answer 요청 차단. → 학생은 자신에게 배정된 unit의 PROBLEM_CROP만 access, PDF·타 학생 크롭 404(AUTH-02). `/units/:executionId/answer`는 SELF_CHECK 이후에만(GRADE-01 403 ANSWER_NOT_AVAILABLE). 학생 DTO에 정답 ID·PDF 없음. learn.test.ts
- [x] 실제 서버 재시작 후 블록·정답 복구. → restart.test.ts(앱·풀 종료 후 새 인스턴스에서 동일 DTO·ops·이미지), E2E 새 브라우저 컨텍스트

통과: PDF-01(직접 제작 PDF, 한글/스캔 PDF는 미검증), PDF-02/03/04/05/06, BLK-01/02(BLK-03은 M2 이후 배정 분리 검증), GRADE-01, AUTH-01/02(자산·교재·블록·ink·answer 전부 타 학원 404). 학생 라이브 필기는 M2.

실행 명령: `pnpm -F @chakchak/api test:integration`(35개, chakchak_app 역할), `pnpm test`(ink 16개), `pnpm test:e2e`(Playwright 1개, 서버 실행 중 필요), 브라우저 수동 확인(Chrome, 마우스).

미검증·남은 일: 한글/스캔/80MB 실제 교재 PDF 렌더 성능, iPad/Android 펜, 태블릿에서 `S3_PUBLIC_ENDPOINT` 설정 후 접속, 개념·영상·독립 세트 블록(M3), 학생 필기·자가채점(M2).

## M2. 문제 위 학생 필기·자가채점 — 완료 (2026-10-28)

- [x] 논리 좌표·원본/학생/교사 레이어, 문항별 attempt. → 시도마다 ATTEMPT ink 문서 + STUDENT 레이어(ADR-005). 원본 이미지는 img 레이어, 정답·교사 획은 overlay 레이어로 분리. solve.test.ts BLK-03(같은 블록 두 학생 문서 분리)
- [x] 펜·지우개·undo·손가락 이동·여백 확장. → 펜/획 지우개/undo·redo, 손가락 한 개 이동·두 개 확대, 마우스 ‘이동’ 도구, ‘여백 추가’(좌표 불변). 손가락·펜 구분은 마우스·코드로만 확인, 실기기 미검증(INK-04)
- [x] IndexedDB outbox와 서버 operations 저장·ACK. → 문서별 clientId·clientSeq·미전송 op 보관, 250ms 묶음, ACK된 것만 제거, online 이벤트·지수 백오프 재전송
- [x] 새로고침·강제 종료 후 저장 획 복구. → E2E: 서버 불통 중 필기 → 새로고침 → ‘저장 안 된 획 다시 보내는 중’ → 복구 후 snapshot 3획(INK-05). 브라우저 수동: 새로고침 후 획·여백 복원
- [x] 다 풀었어요→해당 손글씨 정답→정오 선택→수정 시도. → complete(워터마크 검사·멱등), 정답 겹침 패널, self-check CORRECT/INCORRECT, 틀리면 ‘이어서 고치기’(op 복사)/‘새로 풀기’, 정책(ALWAYS/ON_WRONG/WAIT_TEACHER/TEACHER_CHECK)에 따라 AWAITING_REVIEW, 강사 review(PASSED/RETRY/DEFERRED)
- [x] 학생별·문항별 필기 분리, 서버 answer 접근 상태 검사. → 타 학생 문서 404, 정답 문서 404, SELF_CHECK/AWAITING_REVIEW/이전 시도 쓰기 409, 정답은 isAnswerVisible 상태에서만

통과: INK-01/02/03/05, GRADE-01/02, AUTH-02, BLK-03. INK-04(펜+손바닥)·INK-06(두 기기 lease)은 미검증(M4). 실행 명령: `pnpm test`(domain 6·ink 16), `pnpm -F @chakchak/api test:integration`(40), `pnpm test:e2e`(2), Chrome 수동: 필기 3획·여백·새로고침 복원·다 풀었어요·틀렸어요(이어서)·2번째 시도·맞았어요·완료, DB에서 시도 1(INCORRECT, 3 op)·시도 2(CORRECT, 4 op) 확인.

미검증·남은 일: iPad/Android 펜·손바닥, 교사 첨삭 레이어 UI(M4), 강사 판정 UI(M4 모니터링에서), 도움 요청 버튼(M4).

## M3. 네 블록 수업 편성·독립 세트 — 진행 중

### M3-1. 수업계획 편집·게시 — 완료 (2026-10-29)

- [x] 수업 만들기·목록·학생 추가·시작/종료. → `/teacher/sessions`, `POST /sessions`(반 등록 학생 검증, 같은 날 중복 차단), `/sessions/:id/students`, `/start`·`/end`. 강사는 담당 반·자기 수업만(403), 타 학원은 404. 원장은 전체
- [x] 학생별 피드백·목표·순서·예상 시간·교사 확인 정책. → `PUT /plans/:id`(전체 목록 교체, expectedRevision), 화면에서 위/아래 이동·제거·분 입력·정책 3종, 합계/남는 시간 표시(03 §5). 서버 응답 뒤에만 ‘서버 저장됨 HH:MM’
- [x] 수업계획 게시·복사·미시작 항목 수정. → `POST /plans/:id/publish`(게시되지 않은 블록 있으면 409+목록, 항목마다 block_execution·unit_execution·attempt 1 생성, 멱등 키 재전송 동일 응답), `POST /plans/:id/copy`+`copy-candidates`(PLAN-02: 새 plan_block ID, 수행 없음, 목표 복사·피드백 미복사). 게시 후에는 시작·완료 항목까지 잠기고(ADR-007) 그 뒤만 추가·제거·교체·재정렬. 추가 항목은 즉시 수행 생성, 제거는 획이 없는 NOT_STARTED만
- [x] 학생별 현재 활동을 서버 규칙으로 결정. → 기존 `/me/current-activity`(첫 미완료 블록의 첫 미완료 단위)가 게시된 계획의 수행을 그대로 따른다. 게시 후 항목 추가가 태블릿 outline에 반영됨을 E2E로 확인
- [x] 시드의 자동 배정 제거. → `pnpm db:seed`는 블록을 배정하지 않고 빈 초안 계획만 만든다. 배정은 계획 화면에서

통과: PLAN-02, 06 §5-5(시작 항목 보호), AUTH-01/02 일부(타 학원 계획·블록 404, 학생의 계획 API 401). PLAN-01은 한 문제 블록만으로 재정렬·게시를 확인했고, 네 종류를 섞은 수업 2개 실행은 M3-2·3 뒤에 검증한다. 실행 명령: `pnpm -F @chakchak/api test:integration`(46개 중 plans.test.ts 6개), `pnpm test:e2e`(3개 중 m3-plan-flow.spec.ts: 강사 PC + 태블릿 컨텍스트 동시).

### M3-2. 개념 설명·동영상 블록 — 완료 (2026-10-29)

- [x] 개념/영상 블록 authoring과 버전 설정. → `POST /blocks`(CONCEPT/VIDEO 초안), `PATCH /block-versions/:id`에 종류별 config(zod 검사: 영상 구간·YouTube ID 형식), 게시 검사(영상은 READY 파일 또는 YouTube 필수, FILE_NOT_READY/409), revise가 config 복사. 영상은 VIDEO 자산 업로드(MP4 `ftyp`·WebM EBML 매직 넘버, 500MB)
- [x] 개념 설명 교사 종료, 영상 구간·재생 복원·실패 UX. → 강사 `POST /block-executions/:id/start|complete`(revision·멱등, 문제 블록은 409). 학생 `video/progress`(5초·일시정지·구간 끝·pagehide 전송, 첫 저장에서 ACTIVE, playbackFailed 이벤트 기록)·`video/complete`. 재생기는 HTML5 video(업로드)·YouTube iframe API, 지정 구간만 재생, 새로고침 시 서버 저장 위치에서 이어 보기. 실패 시 ‘완료 아님’ 안내와 다시 시도. 학생은 개념 블록을 끝낼 수 없다(409)
- [x] 단위가 없는 블록의 학생 화면·현재 활동 규칙. → `/me/current-activity`가 blockKind별로 unit/concept/video를 채운다(강사 메모 비노출). 개념 대기 화면은 4초 폴링으로 강사 시작·종료를 반영. 계획 화면의 항목에 ‘설명 시작’·‘설명 끝 · 다음으로’·‘다 본 것으로 처리’ 버튼. 기기 화면의 진행 요약도 단위 없는 블록 처리
- [x] 학생 영상 자산 접근 범위. → 자신에게 배정된 영상 블록의 VIDEO 자산만 access(타 학생 404)

통과: 02 §3(개념은 강사 기록, 영상 완료≠이해, 실패 시 완료 아님), PLAN-01 일부(개념·영상·한 문제 세 종류 혼합 계획을 실제 수행), AUTH-02(영상 자산). 실행 명령: `pnpm -F @chakchak/api test:integration`(51개 중 concept-video.test.ts 5개), `pnpm test:e2e`(4개 중 m3-concept-video.spec.ts: 강사 UI로 두 블록 제작·WebM 업로드 → 세 종류 계획 → 태블릿 개념 대기→설명 중→영상 재생·구간 끝·위치 저장→새로고침 이어 보기→다 봤어요→문제).

미검증: YouTube 재생(네트워크 필요, 자동 테스트 없음 — Chrome 수동 확인 필요), iPad Safari의 WebM 재생(MP4 권장), 실기기 영상 성능. 독립 세트(네 번째 종류)는 M3-3.

### M3-3. 독립 세트 — 완료 (2026-10-29)

- [x] 독립 세트 페이지·문항 묶음 unit과 정답 연결. → `POST /blocks`(INDEPENDENT_SET), `POST /block-versions/:id/units`(PAGE: 브라우저가 pdf.js로 페이지를 렌더해 올린 이미지 + 페이지 전체 원본(rect 0,0,1,1, 같은 페이지는 원본 재사용), GROUP: 기존 크롭 문항 여러 개를 세로로 합성한 이미지 + unit_problems, 하나면 PROBLEM), 라벨 변경·순서 변경(revision)·삭제(정답 문서 함께), `GET /problem-sources`(묶음 후보). 단위마다 정답 ink 문서가 따로 생기고 게시 시 단위별 answer_version 고정(GRADE-03)
- [x] 독립 세트 학생 진행·채점. → 현재 활동이 블록 안의 첫 미완료 단위를 고르고 `unitPosition`(i/n)을 준다. 단위마다 풀이→다 풀었어요→자기 단위 정답만→자가채점, 마지막 단위 완료 시 블록 완료. 강사 ‘이월’(`POST /block-executions/:id/defer`): 블록 DEFERRED, 남은 단위는 완료로 바꾸지 않고 teacher_result DEFERRED, 현재 활동은 다음 블록으로
- [x] 편집 화면. → `/teacher/blocks/:id` 세트 편집기(단위 목록·라벨·↑↓·삭제, 선택 단위 정답 손글씨·강사 직접 확인, 교재 페이지 범위 추가, 크롭 문항 체크 묶기), 계획 화면에 ‘이월’ 버튼, 학생 화면에 단위 위치
- [x] 첫 획 뒤 ‘다 풀었어요’ revision 충돌 수정. → 완료 전에 단위 최신 revision을 읽는다(M2 E2E가 새로고침으로 우회하던 문제)

통과: GRADE-03(단위 0·1의 정답 획이 각각 x=100/200으로 다른 문서에서 돌아옴, 완료된 단위 정답 유지), PLAN-01(네 종류를 서로 다른 순서로 섞은 계획 2개를 API로 끝까지 수행, 브라우저에서는 개념·영상·문제 혼합과 세트 3단위 수행), BLK-01(단위 3개 정답 누락 목록), 이월. 실행 명령: `pnpm -F @chakchak/api test:integration`(55개 중 independent-set.test.ts 4개), `pnpm test:e2e`(5개 중 m3-independent-set.spec.ts: 브라우저 pdf.js 페이지 렌더·업로드, 크롭 합성, 단위별 정답, 태블릿 3단위 풀이·채점).

### M3-4. 시간 기록 — M4로 이관

- [ ] 계획·실제 개입 시간을 별도 기록. → 실제 지도 구간(interventions)은 M4의 질문·지도 흐름과 함께 기록한다. 계획 시간은 M3-1에서 저장됨.

M3 완료 조건: PLAN-01/02·GRADE-03 통과(위). 네 블록 혼합 수업 2개는 통합 테스트로 수행했고, 브라우저 종단은 세 종류 혼합 + 세트 단독으로 나누어 확인했다.

## M4. 교사 실시간 모니터링·첨삭·질문 — 진행 중

### M4-1. 실시간 기반·강사 라이브 — 완료 (2026-10-29)

- [x] 인증된 WS 구독, snapshot/seq catch-up. → `/api/v1/realtime`(@fastify/websocket, 쿠키 세션·Origin 검사, 미인증 4401). 채널 `session:`·`student:`·`ink:`·`device:`마다 구독 시 DB로 권한 검사(타 학원·타 학생 NOT_FOUND). `ink.operations`를 WS로 보내면 같은 적용 로직(`ink/apply.ts`)으로 영속 후 `ink.ack`. 클라이언트는 WS 우선·HTTP 폴백(06 §2), 받은 op의 seq 틈은 snapshot 재조회(SYNC-03), 중복 operationId는 duplicates로 응답·미방송
- [x] 학생 작성 중 획이 교사 PC 카드에 반영. → `/teacher/sessions/:id/live`(03 §8): 2열 카드(이름·기기 연결·현재 활동·단계·작성 중 필기 캔버스·획 수), 선택 확대, 오른쪽 대기열(확인 요청·수행 과제 없음·연결 끊김·미배정·미게시·완료). 획은 HTTP/WS 어느 경로로 와도 `ink:<doc>` 구독자에게 방송(SYNC-01). 카드에서 통과/다시 풀기/이월, 개념 설명 시작·끝
- [x] 연결 상태·시각·저장 상태. → 태블릿 상단·라이브 상단에 실시간 연결 배지(연결됨/연결 중/끊김), 라이브는 끊겨도 20초 폴링, 마지막 갱신 시각. 기기 presence(WS 연결 또는 60초 내 접속)
- [x] 활동 변경 알림. → 단위 명령·블록 명령·영상 진행·계획 게시/변경·기기 인/아웃 뒤 `activity.changed`를 수업·학생 채널로 방송. 태블릿은 4초 폴링 대신 푸시로 전환(폴링은 15초 보조). 강사 판정이 태블릿에 즉시 반영
- [x] 권한 철회 시 연결 종료(AUTH-03). → 인/아웃·로그아웃 시 그 기기/세션의 연결을 4001로 닫고 재접속하게 한다. 해제된 기기는 DEVICE principal로 붙어 학생 채널을 구독할 수 없다

통과: SYNC-01/03, AUTH-01/02/03(실시간 구독), 라이브 DTO. 실행 명령: `pnpm -F @chakchak/api test:integration`(61개 중 realtime.test.ts 6개, 실제 WS 연결), `pnpm test:e2e`(6개 중 m4-live.spec.ts: 강사 라이브+태블릿 동시, 인→6초 내 전환, 획 2개 카드 반영, 확인 요청→통과→태블릿 즉시 전환, 아웃→대기). M2 E2E는 WS 경로를 끊고 HTTP도 차단한 상태의 INK-05 복구로 갱신.

미검증: SYNC-02(30초 단절 후 재연결 중복/유실 없음)·SYNC-04(서버 재시작)는 M4-4에서 실제 두 브라우저로, INK-06 writer lease는 M4-3.

### M4-2. 도움 요청·지도·판정 — 완료 (2026-10-29)

- [x] 한 번 도움 요청, 자동 맥락, 중복 방지·취소·대기열. → `POST /help-requests`(본문 없음, 서버가 현재 블록·단위·시도·상태를 context_snapshot과 라벨 ‘블록 · 단위 · 상태’로 첨부, kind는 확인 대기면 REVIEW 아니면 HELP), 같은 학생·단위의 활성 요청은 partial unique로 하나(중복 클릭은 기존 요청 200), 취소는 OPEN/ACKNOWLEDGED만(지도 중 409), `GET /me/help-requests`, 강사 `GET /sessions/:id/help-requests`. 라이브 대기열에 질문/확인·라벨·대기 시간·읽음·약속·초과 표시. 0004 마이그레이션(help_requests·teaching_interventions)
- [x] 지도 시작/종료, 재방문 약속, 통과/재시도/이월. → `acknowledge{promiseInMinutes?}`(읽음·약속, 대기 종료 아님), `POST /interventions/start`(실제 지도 시작, 활성 요청 자동 연결·IN_SERVICE, 강사당 열린 지도 하나: 다른 학생 지도 중이면 SWITCHED로 종료), `/interventions/:id/end{RESOLVED|CONTINUE|DEFERRED}`(해결이면 요청 RESOLVED, 계속이면 ACKNOWLEDGED), `resolve`. 강사 판정(review)은 그 단위의 활성 요청을 ‘판정 X’로 해결. 확인 대기 전이 시 SYSTEM이 REVIEW 요청 자동 생성(02 §8 대기 측정)
- [x] 계획·실제 개입 시간 기록 (M3-4 이관). → teaching_interventions.started_at/ended_at, `GET /sessions/:id/interventions`, 라이브 카드에 ‘오늘 지도 m:ss’, 요청 DTO에 waitingSeconds(요청→첫 지도 시작/취소)·overdueSeconds(약속 초과). 계획 시간은 plan_blocks.estimated_minutes
- [x] 태블릿 바(03 §7). → ‘✋ 선생님’ 한 번 → ‘요청했어요 · m:ss 대기 · 취소’ → ‘선생님이 확인했어요 · HH:MM쯤 오실 거예요’ → ‘선생님이 함께 보는 중’. help.changed 푸시로 즉시 반영. 문제·자가채점·확인 대기·영상 화면에 표시

통과: HELP-01(자동 첨부·중복 1개·취소·재요청), HELP-02(다음 단위로 넘어가도 요청 대상 불변, 새 단위 요청 별도), 02 §8 시각 분리, 강사당 열린 지도 하나, 타 학원·타 학생 404. 실행 명령: `pnpm -F @chakchak/api test:integration`(66개 중 help.test.ts 5개), `pnpm test:e2e`(7개 중 m4-help.spec.ts: 태블릿 ✋ → 대기열 → 읽음·약속 → 지도 시작 → 해결, 모두 6초 내 푸시).

### M4-3. 교사 첨삭 레이어·writer lease — 완료 (2026-10-31)

- [x] 교사 태블릿 첨삭이 학생 화면에 별도 레이어로 반영. → `POST /ink/:id/layers`(ATTEMPT 문서에 교사 1명당 TEACHER 레이어, 201/200), 교사는 자기 첨삭 레이어에만·학생은 자기 레이어에만 쓰기(403), 다른 레이어의 획을 CHUNK/END/DELETE/RESTORE하면 403(INK-02 서버 보장). 강사 PC 라이브의 확대 화면과 새 태블릿 첨삭 화면 `/teacher/sessions/:id/annotate`가 같은 `TeacherInk`(첨삭 펜·자기 첨삭만 지우개·undo·확대·저장 상태)를 쓴다. 획은 `ink:` 채널로 학생 태블릿에 즉시 ‘선생님 첨삭 N’ 겹침 표시. 학생 지우개는 교사 획에 닿지 않는다. 방송은 보낸 연결도 포함하고 clientId로 자기 op를 무시한다(같은 브라우저의 카드가 첨삭을 받도록, ADR-010 갱신). 0005 마이그레이션
- [x] writer lease (INK-06). → `document_write_leases`(문서·레이어당 하나, 보유자는 교사 로그인 세션/학생 기기 세션, TTL 90초). 쓰기가 암묵적으로 얻거나 갱신하고, 다른 기기의 유효한 lease면 409 `WRITE_LEASE_REQUIRED`(op 미저장·아웃박스 보존). `POST /ink/:id/lease {takeover}`로 명시적 인계, 보유자가 바뀌면 lease ID가 바뀌고 `ink.lease_changed` 방송 → 이전 기기는 읽기 전용 배너(‘보내지 못한 획 N개’)와 ‘이 기기에서 이어 쓰기’. snapshot에 `writableLayerId`·`lease(heldByMe)`. 기기 아웃·재배정 시 그 기기의 lease 삭제. ADR-012
- [x] PC 선택 공유 (03 §8). → `PUT /sessions/:id/focus`(서버 메모리, 강사별), `session.focus_changed`, 라이브 DTO `focus`. 태블릿 첨삭 화면은 ‘PC에서 선택: 이름 · 열기/무시’로 안내만 하고 자동 이동하지 않는다

- [x] 단위 전환 직후 캔버스 경쟁 수정. → 새 단위의 라벨이 먼저 바뀌고 이전 문서의 캔버스가 한 렌더 동안 남아 있던 문제(그 사이의 획은 이전 문서 아웃박스로 들어감). `useInkDocument.ready`(지금 문서·레이어의 snapshot을 읽었는지)로 학생·정답·첨삭 캔버스를 가리고, `InkCanvas`는 폭을 재기 전에도 100%×비율로 크기를 가져 마운트 직후 좌표가 맞는다. WS 오류 이벤트에 `details`를 실어 lease 보유 기기·만료 시각이 HTTP와 같게 전달된다

통과: INK-02(학생 지우개로 가로질러도 교사 획 보존, 서버 403), INK-06(두 세션 409 → 인계 → lease_changed → 이전 세션 409·읽기 전용, 기기 아웃 시 해제, 아웃 없는 기기 교체는 인계 필요), 03 §8 선택 공유, AUTH-01/02(타 학원·학생의 레이어 생성·lease 404/401/403). 실행 명령: `pnpm -F @chakchak/api test:integration`(71개 중 annotate-lease.test.ts 5개), `pnpm test:e2e`(8개 중 m4-annotate.spec.ts: 강사 PC + 학생 태블릿 + 교사 태블릿 세 컨텍스트). 미검증: 실제 펜 기기에서의 교사 태블릿 첨삭(마우스만), 손바닥 거치.

### M4-4. 재연결·서버 재시작 검증 — 완료 (2026-10-31)

- [x] 실제 두 브라우저/기기에서 reconnect·서버 restart 검증 (SYNC-02/04). → tests/e2e/m4-reconnect.spec.ts(강사 PC + 학생 태블릿 컨텍스트). SYNC-02: 태블릿의 실시간을 끊고 ink HTTP를 실패시킨 채 31초 동안 3획 → ‘연결 끊김 · 미전송 3’, 서버 op 1개 유지 → 복구 뒤 SERVER_SAVED, 서버 STROKE_ADD 4개(중복·유실 없음), 강사 카드 4획. 강사 PC를 끊은 사이 학생 2획 → 카드 그대로 → 재연결 시 6획. SYNC-04: tsx watch가 보는 main.ts를 touch해 API 프로세스를 실제로 재시작 → 양쪽 배지 끊김 → 재시작 중 2획 → 재연결 뒤 저장·카드 3획·DB 3개 → 태블릿·강사 새로고침 모두 DB 기준 3획
- [x] 발견한 틈 수정. → (1) 재접속 뒤 재구독되면 `subscribed.cursor`(서버 latest_seq)와 내가 아는 seq를 비교해 크면 snapshot을 다시 읽는다(끊긴 사이 새 op가 없으면 알 길이 없던 문제). (2) 실시간이 OPEN으로 돌아오면 백오프를 기다리지 않고 아웃박스를 바로 보낸다. (3) 프록시가 API에 닿지 못해 502/503/504나 JSON이 아닌 본문을 돌려주면 ‘저장 실패’가 아니라 네트워크 단절로 보고 재시도한다(이전에는 서버 재시작 1초 동안의 획이 ERROR로 멈췄다)
- [x] 전체 E2E 반복 중 드러난 간헐 실패 수정. → 세트 편집기가 교재 목록 응답을 두 번 받으면(StrictMode·늦은 응답) 사용자가 이미 고른 교재를 첫 교재로 덮어쓰던 문제를 함수형 상태 갱신으로 수정(m3-independent-set 2회 반복 통과)
- 미검증: 실제 Wi-Fi 끊김(기내 모드)·태블릿 절전 복귀는 브라우저 라우팅 차단으로 대신했다. 기기 presence는 M4-1 규칙대로 60초 내 접속이면 ‘온라인’이라 30초 단절로는 ‘끊김’으로 바뀌지 않는다. 다중 API 프로세스는 범위 밖(ADR-010)

통과: SYNC-02/04, INK-05 재확인. 실행 명령: `pnpm test:e2e tests/e2e/m4-reconnect.spec.ts`(약 70초, `pnpm dev`의 tsx watch 필요).

통과 조건: HELP-01/02, SYNC-01~04, INK-04/06, AUTH-03/04. 마우스만으로 펜 완료를 선언하지 않는다.

## M5. 사전 대체학습·예약·복귀 — 완료 (2026-10-31)

- [x] 기학습 범위 확인·미노출 problem source 기반 후보 관리. → 0006 마이그레이션(fallback_policies·fallback_candidates·fallback_assignments·problem_reservations·problem_exposures, block_executions는 계획 항목 또는 대체 배정 중 하나). `PUT /plans/:id/fallback`(자동 배정 on/off, 순서 있는 후보, 게시된 문제 블록만, ‘이미 학습한 범위 확인’ 플래그 — 미확인 후보는 저장만 되고 배정에 쓰지 않음). 계획 화면 ‘대체학습 후보’ 패널(검색·추가·확인·순서·범위 메모·배정 가능 단위 수). 배정 가능 = 단위의 모든 문항이 노출 이력·활성 예약·시작된 수행·오늘 계획 어디에도 없음
- [x] 도움/확인 대기 트리거와 수동 배정. → 학생 ✋(HELP)·확인 대기 자동 REVIEW 생성 시 같은 트랜잭션에서 조건 검사(자동 켜짐, 진행 중 배정 없음, 활성 요청이 현재 계획 단위, 강사가 지도 중 아님) 후 배정. 후보가 없어도 질문은 생성된다(06 §5-1). 강사 수동 `POST /fallback-assignments {mode:NEW}`, 라이브 카드 ‘새 문제 배정’(기다리는 학생에게만)
- [x] 원자적 예약, 노출 이력, 중복 배정 차단. → 학생 행 FOR UPDATE + problem_reservations (학생, 원본 문항) partial unique. 경합 시 SAVEPOINT 롤백 후 다음 단위. 표시 수신 확인 `POST /units/:id/rendered`에서 problem_exposures(PLAN/FALLBACK) 기록·예약은 EXPOSED로 전환, 첫 획·완료도 노출 행을 보강. 취소된 예약은 풀리고 노출로 남지 않는다
- [x] 원래 질문 유지와 resumePointer 저장. → 배정 시 원래 블록·단위·시도·상태·ink seq를 resume_pointer에 저장. 원래 help_request는 손대지 않고(기존 단위 고정, HELP-02) 대체 문제의 ✋는 새 요청. `/me/current-activity`는 진행 중 배정이 있으면 대체 단위를 돌려주되 fallback 메타(원래 문제 제목·질문 ID·복귀 명령)를 붙이고 outline에 ‘대체’ 항목을 덧붙인다
- [x] 미완료 대체 과제 이어하기와 새 문제 배정 구분. → RESUME 배정은 새 노출·예약 없이 같은 수행을 새 배정 행으로 옮긴다(kind RESUME, resumes_assignment_id). 학생 바 ‘중단했던 대체 문제를 이어서’, 카드 ‘대체 이어 풀기’. 재개된 중단 배정은 목록에서 빠진다
- [x] 필기 중 재개입 시 안전한 복귀·수신 확인. → `POST /fallback-assignments/:id/return`(commandId 발급, 재전송 시 같은 ID; 미표시 예약은 바로 취소), `activity.return_requested` 푸시. 학생 기기는 미전송 획을 flush한 뒤 `POST /me/fallback/:id/return-applied {commandId}` → 미완료면 PAUSED·완료였으면 RETURNED. 적용 전까지 카드에 ‘복귀 전달 대기’. 강사 ‘지도 시작’도 자동으로 복귀 명령을 보낸다. 원래 단위의 시도·필기 문서·상태는 그대로(FALL-04)
- [x] 후보 소진·재개입 지연·대체 장기화 표시. → 배정 실패 시 fallback_policies.exhausted_at + learning_events ‘fallback.exhausted’, 수동 배정 409 NO_ELIGIBLE_FALLBACK, 계획 패널 경고·카드 ‘대체 자료 소진’·대기열 그룹. 대기열 ‘복귀 전달 대기’, ‘대체학습 15분 이상’, 카드에 대체 경과·오늘 대체 n문제·누적 시간
- 미검증: 두 교사가 서로 다른 PC에서 동시에 배정하는 경우는 통합 테스트(같은 세션 두 요청)로만, 실기기 복귀 지연(오프라인 태블릿에 명령 전달 대기)은 브라우저로만 확인

통과: FALL-01~06, 동시 예약 1건만 성공, 복귀 명령 재전송 동일 commandId·잘못된 명령 409·적용 멱등. 실행 명령: `pnpm -F @chakchak/api test:integration`(77개 중 fallback.test.ts 6개), `pnpm test:e2e`(11개 중 m5-fallback.spec.ts: 계획 화면 후보 설정 → ✋ 자동 배정 → 복귀 → 이어 풀기 → 다음 문제 → 지도 시작 시 자동 복귀). ADR-013

## M6. 원장 관제·종료 보고·현장 시범 — 구현 완료, 시범 미실시 (2026-10-31)

- [x] 수업별 상태, 질문 지연, 약속 초과, 완료 목표, 마지막 갱신. → `GET /director/live`(원장만, 강사 403): 오늘·진행 중 수업마다 학생별 현재 활동·기기 연결(온라인/불명/없음)·진행·필수 목표·요청 대기·지도·대체학습·마지막 활동 시각과 경보(질문 10분, 약속 초과, 대체 15분/2회, 복귀 전달 대기, 소진, 종료 15분 전 확인 남음, 과제 없음, 연결 불명). 기준값은 `director/service.ts` THRESHOLDS(07의 초기값, 조정 가능). `/director/live` 화면은 수업 채널 구독 + 20초 폴링, 마지막 갱신 시각 표시. 강사 효율 순위 없음
- [x] 학생 풀이 읽기 전용 drill-down. → 관제에서 학생 행 선택 → 현재 시도 문서를 읽기 전용 캔버스로. 정답 문서·ID는 DTO에 없음. 원장 화면에 학생 활동을 바꾸는 버튼 없음
- [x] 종료 결과·RPM 숙제·다음 시작점, 날짜별 조회. → 0007 `session_summaries`. `GET /sessions/:id/report`(블록·단위별 상태·시도·자가채점·오답·강사 판정, 미해결 요청, 지도 횟수·시간, 대체학습, 서버 제안 다음 시작점, 요약), `PUT /sessions/:id/students/:studentId/summary`(완료 범위·미해결 메모·RPM 숙제·다음 시작점, revision, finalize). 화면 `/teacher/sessions/:id/report`, 수업 목록의 ‘기록’ 링크(날짜별 목록은 기존 from/to). 종료는 미해결 요청·단위 상태를 바꾸지 않는다(REPORT-01)
- [x] 지원 요청/확인 이력. → 0007 `support_requests`. 원장 `POST /support-requests`(수업·학생·메모) → 강사 라이브 상단 바에 즉시 → `POST /support-requests/:id/acknowledge`(응답 문구, 멱등) → 관제·기록에 ‘강사 확인 · 응답’. ‘읽음’만으로 확인 처리하지 않는다
- [x] DB/파일 백업·복원 실행 안내와 실제 복원 테스트. → `scripts/backup.sh`(객체 → pg_dump 순서, manifest sha256), `scripts/restore.sh <dir> [DB] [--objects]`(별도 DB에 pg_restore, 자산 행 ↔ 백업 객체 대조, 버킷 verify). 2026-10-31 로컬 실행: 학원 2·블록 버전 283·단위 288·ink 문서 291·op 252·정답 288·READY 자산 423 복원, 누락 객체 0, 버킷 1849개 전부 일치 → OPS-01 통과. README ‘백업·복원’ 절
- [x] 두 학원 권한 누출 테스트 전체 통과. → tenant-leak.test.ts(AUTH-01): B 강사의 A 리소스 읽기 16종·쓰기 22종(계획·게시·대체 설정·수업 시작/종료·학생 추가·focus·요약·판정·이월·첨삭 레이어·lease·정답 op·블록 게시/개정·요청 읽음/해결·지도·대체 배정·기기 인/아웃·지원 확인) 전부 404/403, A 데이터 불변, B 목록 API에 A 항목 없음, B 학생의 A 문서·단위·자산·요청 거부, WS 채널 5종 구독·op 전송 NOT_FOUND
- [ ] 6명·120분 태블릿 시범, 준비 시간·대기 지표 기록. → **미실시**(실기기·학생·강사 필요). 준비물·절차·측정표를 docs/11_FIELD_TRIAL.md에 마련. 펜·손바닥(INK-04)·실제 Wi-Fi 단절(SYNC-02)도 이때 함께 검증

통과: OPS-01, REPORT-01, AUTH-01 전체, 종단 흐름(m6-director-report: 관제 → 지원 필요 → 강사 확인 응답 → 읽기 전용 풀이 → 종료 → 기록 요약 확정). OPS-02(저장소 quota/네트워크 실패 시 거짓 ‘저장 완료’ 없음)는 M1 업로드 complete 검증·M2 아웃박스·M4-4 5xx 재시도로 커버. 실행 명령: `pnpm -F @chakchak/api test:integration`(85개 중 director 4·tenant-leak 4), `pnpm test:e2e`(12개). ADR-014

## 상용화 전 별도 단계

다중 학원 운영 규모, 보존/삭제 정책, 호스팅·비용, 계정 복구, 고객 지원, 교재 이용 범위, 약관, 결제, 상표 확인을 결정한다. MVP의 로컬 성공을 즉시 판매 가능한 서비스 출시로 표현하지 않는다.

## 진행 기록

| 날짜 | 단계 | 실제 완료 | 검증 | 남은 일 |
|---|---|---|---|---|
| 2026-10-27 | 문서 인계 | 개발 초기 문서·참고 HTML 정리 | 문서 링크·요구사항 점검 | M0부터 서버 앱 구현 |
| 2026-10-27 | M0 | 워크스페이스, Docker Postgres+RustFS, DB 역할 분리, 초기 스키마·RLS, 인증(세션·CSRF·학생 토큰), 시드, 웹 로그인 골격 | 통합 13 통과(app 역할), typecheck/lint 통과, 브라우저 로그인 확인 | M1: 자산 업로드→교재함→크롭→정답→게시→학생 화면 |
| 2026-10-28 | M1 | 자산 파이프라인(presigned PUT·서버 검증), 교재함, pdf.js 크롭 작업실, 한 문제 블록 초안/게시/새 버전, 정답 ink ops+ACK, 보관함, 시드 배정, 학생 현재 활동·정답 차단, 멱등 키·감사 이벤트 | 통합 35(신규 22) 통과, ink 단위 16, Playwright E2E 1, Chrome 수동: 크롭 4개·회전 크롭·정답 5획→undo·지우개→새로고침 복원→게시→시드 배정→학생 화면, 손상 PDF 거부 | M2: 학생 필기 레이어·IndexedDB 아웃박스·다 풀었어요→자가채점. 펜 실기기 미검증 |
| 2026-10-28 | 기기 모델 전환 (ADR-006) | 학생 로그인 제거, 태블릿 기기 계정·세션, 강사 PC 학생 인/아웃 API·화면, 태블릿 대기 화면·자동 전환, 시드 기기 계정 7개, 0002 마이그레이션 | 통합 40(auth 재작성), E2E 2(기기 로그인→인→수업→아웃), Chrome 수동 | 실시간 전환(M4 WebSocket), 기기 온라인 표시 정밀화 |
| 2026-10-28 | M2 | 시도별 ATTEMPT 문서·STUDENT 레이어, 학생 ink 쓰기 권한·잠금, IndexedDB 아웃박스, complete(워터마크)·self-check·review API, 도메인 전이 규칙, 학생 풀이 화면(펜·지우개·undo·이동·확대·여백·정답 겹침·자가채점) | 통합 40(신규 5), domain 6, E2E 2(오프라인 복구 포함), Chrome 수동 전체 흐름 | M3: 개념·영상·독립 세트 블록, 수업계획 편집·게시. 펜 실기기·교사 첨삭 UI 미검증 |
| 2026-10-29 | M3-1 | 수업 목록·만들기·학생 추가·시작/종료 API와 화면, 학생별 계획 편집(피드백·목표·블록 순서·시간·정책)·저장·게시·복사 API와 화면, 게시 시 수행 인스턴스 생성, 게시 후 시작 항목 잠금·미시작 항목 즉시 반영, 시드 자동 배정 제거 | 통합 46(신규 6: plans.test.ts), E2E 3(신규 m3-plan-flow: 강사 PC+태블릿), typecheck/lint, 스크린샷으로 레이아웃 확인 | M3-2 개념·영상 블록, M3-3 독립 세트, 네 종류 혼합 수업 2개 실행(PLAN-01 전체) |
| 2026-10-29 | M3-2 | 개념 설명·동영상 블록 제작/설정/게시(영상 업로드·YouTube·구간), 강사의 설명 시작/종료·완료 명령, 학생 영상 위치 저장·복원·완료·실패 기록, 단위 없는 블록의 현재 활동 규칙과 학생 화면, 영상 자산 학생 접근 범위, 0003 progress 컬럼 | 통합 51(신규 5), E2E 4(신규 m3-concept-video: 실제 WebM 재생·구간 끝·복원), 단위 22, typecheck/lint, 스크린샷 | M3-3 독립 세트(GRADE-03), 네 종류 혼합 수업 2개 실행(PLAN-01 전체), YouTube 수동 확인 |
| 2026-10-29 | M3-3 | 독립 세트 단위 편집 API(페이지·묶음·라벨·순서·삭제·문항 목록), 단위별 정답·게시, 학생 단위 위치·순차 진행, 블록 이월, 세트 편집 화면(pdf.js 페이지 렌더 업로드, 크롭 합성), 완료 전 revision 재조회 | 통합 55(신규 4: 네 종류 혼합 계획 2개 API 수행 포함), E2E 5(신규 m3-independent-set), 단위 22, typecheck/lint, 스크린샷 | M4 실시간 모니터링·첨삭·질문(+개입 시간 기록) |
| 2026-10-29 | M4-1 | WebSocket 실시간(인증·채널별 권한·ink op 양방향·ACK·catch-up·활동/presence/할당 변경 방송·권한 철회 시 종료), 강사 라이브 화면(카드·작성 중 필기·대기열·판정/블록 명령), 태블릿·학생 화면 푸시 전환, 연결 상태 배지 | 통합 61(신규 realtime 6), E2E 6(신규 m4-live; m2 WS 차단 보강), 단위 22, typecheck/lint | M4-2 도움 요청·지도·개입 시간, M4-3 첨삭·lease, M4-4 재연결/재시작 |
| 2026-10-29 | M4-2 | help_requests·teaching_interventions(0004), 학생 한 번 누르기·자동 맥락·중복 방지·취소, 강사 읽음·약속·지도 시작/종료·해결, 확인 대기 자동 REVIEW 요청·판정 시 해결, 대기/초과/지도 시간 계산, 라이브 대기열·지도 중 바·카드 배지, 태블릿 도움 바, help.changed 푸시 | 통합 66(신규 help 5), E2E 7(신규 m4-help), 단위 22, typecheck/lint | M4-3 교사 첨삭 레이어·writer lease, M4-4 재연결/재시작 검증 |
| 2026-10-31 | M4-3 | 교사 첨삭 레이어(생성 API·권한·타 레이어 획 보호), document_write_leases(0005)·쓰기 시 lease 획득/갱신·409·명시적 인계·lease_changed 방송·기기 아웃 시 해제, snapshot writableLayerId/lease, 강사 PC 확대 화면 첨삭·태블릿 첨삭 화면·PC 선택 공유, 학생 화면 ‘선생님 첨삭’ 배지·lease 배너, 방송에 보낸 연결 포함(clientId로 구분) | 통합 71(신규 annotate-lease 5, restart·realtime 갱신), E2E 8(신규 m4-annotate: PC+학생 태블릿+교사 태블릿), 단위 22, typecheck/lint | M4-4 재연결·서버 재시작 검증(SYNC-02/04), M5 대체학습 |
| 2026-10-31 | M4-4 | 재구독 cursor 기반 snapshot 따라잡기, 실시간 복귀 시 즉시 재전송, 프록시 5xx·비JSON 응답을 재시도 대상으로, 두 브라우저 E2E(31초 단절 → 복구 중복/유실 없음, 강사 단절 중 획 따라잡기, API 프로세스 재시작 → 재연결·저장·DB 기준 복원) | E2E 10(신규 m4-reconnect 2), 통합 71, 단위 22, typecheck/lint | M5 사전 대체학습·예약·복귀 |
| 2026-10-31 | M5 | 대체학습 정책·후보(기학습 확인, 게시 블록만)·배정 가능 판정, 자동/수동 배정(원자적 예약·SAVEPOINT·소진 경보), 표시 확인 노출·첫 획/완료 보강, 현재 활동의 대체 단위·resume_pointer·outline, 완료 후 다음 단위 자동, 복귀 명령·학생 적용 확인·PAUSED/RETURNED, 이어 풀기(RESUME), 취소, 라이브 카드·대기열·계획 패널·학생 바 | 통합 77(신규 fallback 6), E2E 11(신규 m5-fallback), 단위 22, typecheck/lint | M6 원장 관제·종료 보고·현장 시범 |
| 2026-10-31 | M6 | 원장 관제 API·화면(경보·읽기 전용 풀이·지원 요청/확인), 수업 기록 API·화면·학생별 요약(RPM 숙제·다음 시작점·확정), 백업/복원 스크립트와 실제 복원 확인, 두 학원 권한 누출 테스트 전체, 현장 시범 계획 문서 | 통합 85(신규 director 4, tenant-leak 4), E2E 12(신규 m6-director-report), 단위 22, typecheck/lint, 백업→별도 DB 복원 대조 통과 | 현장 시범(실기기), 상용화 전 별도 단계 |
