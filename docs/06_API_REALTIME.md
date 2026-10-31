# 06. API·실시간 계약

아래는 논리 계약이다. Claude Code는 요청/응답 스키마를 코드로 정의하고 OpenAPI 또는 동등한 실행 가능 명세로 문서화한다. 가짜 UUID를 실제 fixture ID로 취급하지 않는다.

## 1. 공통

- `/api/v1`, JSON, 서버 시각 ISO 8601 UTC. 바이너리는 권한이 있는 저장소 경로로 전송.
- 모든 변경 명령에 Idempotency-Key. 동일 사용자·키·동일 요청은 동일 결과, 다른 요청 본문은 409 IDEMPOTENCY_CONFLICT.
- 경쟁 변경에 expectedRevision. 충돌 시 최신 revision과 다시 읽어야 할 aggregate ID를 반환한다.
- academy는 서버 인증 컨텍스트에서 결정. 요청의 리소스 ID가 해당 학원·권한 범위에 있는지 검증.
- 성공은 데이터가 영속 저장된 뒤 반환. 실패를 200 응답 안에 숨기지 않는다.
- 오류 코드: UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, VALIDATION_FAILED, IDEMPOTENCY_CONFLICT, REVISION_CONFLICT, INVALID_TRANSITION, ANSWER_NOT_AVAILABLE, FILE_NOT_READY, NO_ELIGIBLE_FALLBACK, WRITE_LEASE_REQUIRED, PAYLOAD_TOO_LARGE.
- 실패 응답은 code, 한국어 message, requestId, 재시도 가능 여부를 포함한다. 학생에게 서버 stack trace를 노출하지 않는다.

## 2. 주요 HTTP API

| 메서드/경로 예시 | 권한 | 계약 |
|---|---|---|
| POST /auth/login, /auth/logout | 계정 | 인증·세션·만료 |
| POST /student-access/redeem | 학생 입장 토큰 | 본인 수업에 한정된 세션 발급 |
| POST /assets/upload-intents | 교사/원장 | 종류·용량 검증 후 업로드 발급 |
| POST /assets/:id/complete | 업로더 | 실제 파일 검증, READY/FAILED |
| GET /assets/:id/access | 권한자 | 현재 권한 재검증 후 짧은 signed URL |
| POST /textbooks/:id/versions | 교사 | 업로드 PDF 연결, 교재 버전 |
| POST /blocks/crops | 교사 | source version, pageIndex, rotation, rect, crop asset → 초안 |
| PUT /block-versions/:id/units/:unitId/answer | 교사 | 초안 unit의 손글씨 답 연결. 정답은 unit 단위(독립 세트는 페이지/묶음마다 별도) |
| POST /block-versions/:id/publish | 교사 | 필수 값 검증 후 불변 버전 게시 |
| GET /blocks | 교사/원장 | 종류·교재·단원·게시 상태 필터 |
| POST /sessions | 교사/원장 | 수업 날짜·참여 학생·담당 지정 |
| PUT /plans/:id | 담당 교사 | 피드백·목표·블록 순서·대체 규칙 |
| POST /plans/:id/publish | 담당 교사 | 블록 버전 고정·정답 누락 검사 |
| POST /sessions/:id/start | 담당 교사 | 시작 활동·수행 인스턴스 생성 |
| GET /me/current-activity | 학생 | 배정된 현재 단위, 문제 asset, 자신의 필기 포인터 |
| POST /units/:executionId/complete | 학생 | 서버 필기 워터마크 확인 후 자가채점 진입 |
| GET /units/:executionId/answer | 해당 학생/교사 | 채점 가능 상태일 때 해당 단위 답만 반환 |
| POST /units/:executionId/self-check | 학생 | CORRECT/INCORRECT; 다음 전이는 계획 규칙 적용 |
| POST /units/:executionId/review | 담당 교사 | PASSED/RETRY/DEFERRED; 학생은 호출 불가 |
| POST /help-requests | 학생/담당 교사 | 현재 단위·시도 맥락 확인, 활성 중복 제거 |
| POST /help-requests/:id/cancel | 해당 학생 | 허용 상태에서 취소 |
| POST /help-requests/:id/acknowledge | 담당 교사 | 읽음·재방문 약속, 대기 종료 아님 |
| POST /interventions/start, /:id/end | 담당 교사 | 실제 지도 구간 기록 |
| POST /help-requests/:id/resolve | 담당 교사 | 해결 기록, 복귀만으로 자동 해결하지 않음 |
| PUT /plans/:id/fallback | 담당 교사 | 대체학습 자동 배정 on/off, 순서 있는 후보(게시된 문제 블록, 기학습 확인 플래그) |
| POST /fallback-assignments | 서버 규칙/교사 | `{mode:'NEW'}` 후보·기학습·미노출·경합 검증 후 예약, `{mode:'RESUME', assignmentId}` 중단한 대체 단위 이어 풀기 |
| POST /fallback-assignments/:id/return | 교사 | 복귀 명령(commandId). 재전송 시 같은 ID. 미표시 예약은 즉시 취소 |
| POST /fallback-assignments/:id/cancel | 교사 | 진행 중 배정 취소 (예약 해제, 노출 이력은 유지) |
| POST /units/:executionId/rendered | 학생 | 표시 수신 확인 → 노출 기록, 대체 배정 RESERVED→ACTIVE |
| POST /me/fallback/:id/return-applied | 학생 | 필기 전송 뒤 복귀 적용 확인 → PAUSED/RETURNED |
| GET /ink/:id/snapshot?afterSeq=N | 권한자 | snapshot과 이후 operation catch-up |
| POST /ink/:id/operations | 작성권한자 | WS 실패 시 동일 계약의 HTTP 재전송 |
| POST /ink/:id/layers | 교사 | 학생 풀이 문서에 교사 첨삭 레이어(교사 1명당 하나) 만들기, 있으면 그대로 |
| POST /ink/:id/lease | 작성권한자 | 레이어 작성 lease 얻기·갱신. `takeover: true`면 다른 기기의 유효한 lease 인계 (INK-06) |
| POST /ink/:id/lease/release | 보유자 | 자기 lease 놓기 (화면을 떠날 때) |
| PUT /sessions/:id/focus | 담당 교사 | PC가 선택한 학생을 같은 강사의 태블릿에 알림 (서버 메모리, 화면 강제 이동 없음) |
| GET /director/live | 원장 | 오늘·진행 수업별 학생 활동·대기·대체·경보(조정 가능한 초기 기준)·마지막 활동 시각. 읽기 전용 |
| POST /support-requests, /:id/acknowledge, GET /sessions/:id/support-requests | 원장 → 담당 교사 | ‘지원 필요’ 표시와 교사의 확인 응답 (읽음만으로 확인 처리하지 않음) |
| GET /sessions/:id/report | 담당 교사·원장 | 학생별 완료·오답·판정·미해결 요청·지도·대체학습·제안 다음 시작점·요약 |
| PUT /sessions/:id/students/:studentId/summary | 담당 교사·원장 | 완료 범위·미해결 메모·RPM 숙제·다음 시작점 (revision, finalize) |

계획 단계 API와 실시간 상태 API의 DTO를 분리한다. 학생 DTO에 정답 ID·원본 PDF URL을 기본 포함하지 않는다.

## 3. 크롭 요청 예시

```json
{
  "textbookVersionId": "<uuid>",
  "pageIndex": 4,
  "rotation": 0,
  "rect": { "x": 0.08, "y": 0.22, "width": 0.84, "height": 0.19 },
  "viewportConvention": "rotated-page-top-left",
  "cropAssetId": "<uuid>",
  "title": "확인문제 3",
  "expectedRevision": 0
}
```

rect는 [0,1] 범위, 폭/높이는 양수, 합이 1을 넘지 않는다. pageIndex는 원본 PDF 0-based. 서버는 파일과 source version의 소유·READY 상태를 검증한다. 미리보기 렌더를 생성한 페이지와 저장 요청의 페이지가 같은지 확인한다.

## 4. WebSocket

`/api/v1/realtime`. 연결 upgrade 전 인증·Origin 검사. 연결 이후 subscribe·operation·command마다 리소스 권한 확인. 유효기간 만료·권한 철회 시 구독 해제/연결 종료.

구독 예: `session:<id>`(교사·원장), `student-session:<id>`(해당 학생·담당), `ink:<documentId>:<layer>`(권한별). 클라이언트가 학원 ID만 알면 가입할 수 있는 공개 room을 만들지 않는다.

작성 lease(INK-06): `ink.operations`는 레이어의 lease를 암묵적으로 얻거나 갱신한다. 다른 기기(세션)의 유효한 lease가 있으면 409 `WRITE_LEASE_REQUIRED`와 보유 기기 이름·만료 시각을 돌려주고 op는 저장하지 않는다. 보유자가 바뀌면 `ink.lease_changed{documentId, layerId, leaseId, holderLabel, expiresAt}`를 문서 구독자에게 보내고, 자기 leaseId가 아닌 클라이언트는 읽기 전용으로 바뀐다. 다른 레이어(교사 첨삭 ↔ 학생 풀이)는 서로 lease를 공유하지 않으므로 함께 쓸 수 있다.

공통 envelope:

```json
{
  "type": "ink.operations",
  "eventId": "<uuid>",
  "schemaVersion": 1,
  "documentId": "<uuid>",
  "layerId": "<uuid>",
  "clientId": "<device-uuid>",
  "clientSeq": 18,
  "payload": { "operations": [] }
}
```

서버 응답은 request/eventId와 accepted IDs, serverSeq, committedAt을 돌려준다. 클라이언트는 ACK된 operation만 outbox에서 제거한다. seq gap이면 서버 최신 상태를 다시 요청한다.

| 이벤트 | 방향 | 의미 |
|---|---|---|
| subscribe / subscribed | C→S / S→C | 인증된 채널 구독 및 최신 cursor |
| ink.operations / ink.ack | 양방향 | 획 청크·종료·삭제·복원, 영속 ACK |
| ink.snapshot_required | S→C | 오래된 cursor, snapshot 재조회 필요 |
| activity.changed | S→C | 현재 블록·단위·revision 변경 |
| help.changed | S→C | 질문 상태·예약·실제 지도 변화 |
| fallback.assigned | S→C | 새 대체학습 및 원래 요청 ID |
| activity.return_requested | S→C | 원래 단위 복귀 지시, commandId |
| activity.return_applied | C→S | 로컬 필기 저장·전송 후 복귀 적용 확인 |
| teacher.annotation_changed | S→C | 교사 레이어 변경, 권한 범위 수신 |
| presence.changed | S→C | 마지막 확인·offline/stale, 학습 완료 의미 아님 |

## 5. 원자성·재시도 시나리오

1. 질문 접수와 자동 대체 배정은 하나의 상태 명령으로 처리하되 두 엔티티를 별도로 기록한다. 배정 후보가 없더라도 질문은 생성돼야 한다.
2. DB 커밋 뒤 방송 실패: 재접속 시 cursor/DB 조회로 복구. 필요하면 DB outbox에 pending 알림을 남긴다.
3. 학생 중복 클릭/재전송: 동일 명령 키로 기존 결과를 반환한다. 완료·정답 공개 시각이 여러 번 바뀌지 않는다.
4. 복귀 요청이 두 번 도착: commandId로 한 번 적용한다. 원래 resumePointer를 두 번째 요청으로 덮어쓰지 않는다.
5. 강사가 지도 중 계획을 바꿈: 아직 시작 안 한 항목만 업데이트. 현재 단위 변경은 409 또는 명시적 재배정 흐름.
6. 서버 ACK 유실: 클라이언트 재전송, 서버 중복 제거 후 같은 ACK. 필기 중복 출력 없음.
7. 타 학원·타 학생 ID: 객체 존재 여부를 과도하게 노출하지 않고 일관된 거부 응답.

## 6. 부하·한도

HTTP JSON·WS message·stroke point 수·PDF·이미지 크기에 명시적 제한. 초과는 에러와 복구 방법을 제공하며 임의 truncate하지 않는다. 압축·batch·snapshot 정책을 문서화한다. 업로드 실패와 긴 PDF 렌더가 라이브 필기 채널을 막지 않게 한다.
