# 09. 결정 기록·가정·후속 질문

## A. 사용자 확정 사항

| 항목 | 확정 내용 |
|---|---|
| 이름 | 착착 / CHAKCHAK |
| 방향 | 느낌표수학학원 적용 후 타 학원 판매 가능성 검토 |
| 수업 | 중등 개별, 강사 1:학생 4~6, 120분, 다른 진도, 판서식 별도 |
| 계획 | 강사가 학생별로 사전 구성. 웰던 피드백 직접 입력, 연동 후순위 |
| 블록 | 개념 설명·영상·한 문제 풀이·독립 문제 |
| 재사용 | 기본 교재 확인문제 등의 블록 보관·반복 배정 |
| 문제 | 개념교재 PDF를 앱에서 빠르게 크롭하여 블록 생성 |
| 정답 | 입력 최소화, 펜 손글씨 답을 사전 저장 |
| 학생 | 태블릿에 문제 표시, 문제 위에도 직접 필기, 영역 강제 분리 안 함 |
| 질문 | 현재 계획·단위에 자동 연결, 타이핑 없는 간단한 행동 |
| 독립 문제 | 한 페이지 또는 강사 지정 단위로 수행·채점 |
| 대체학습 | 미리 준비한 기학습 범위의 새로운 문제, 앱에서 표시 |
| 모니터링 | 강사 PC에서 풀이, 교사 태블릿 첨삭, 원장 PC 운영 관제 |
| 저장 | 실제 앱에서 서버 저장·관리 필요. 현재 HTML은 로컬 시연 |

## B. 개발을 위해 채택한 기본 가정

다음은 사용자에게 추가로 확정받은 사실이 아니다. 실행 가능한 기본값이며 필요 시 조정한다.

- 채점은 학생이 손글씨 정답을 보고 정오를 표시하는 자가채점. 교사 최종 판정 별도.
- 강사 확인 필수/자가 진행, 오답 수정/즉시 대기는 계획에서 설정. 한 가지 방식으로 고정하지 않음.
- 정상 수행 블록의 순서를 강사가 정하고, 자동 대체 전환은 설정된 조건만 적용.
- 새 문제 기준은 미노출/미시작. 중단한 문제는 ‘이어 풀기’로 별도 제공.
- 최초 콘텐츠 라이브러리는 학원 내부 공유. 다른 학원과 공유하지 않음.
- 펜이 없는 개발 환경은 마우스로 검증 가능하나 실제 태블릿 QA를 대체하지 않음.
- 인증은 로컬 계정/학생별 단기 입장 권한을 기본으로 개발. 상용 SSO는 미정.
- 독립 문제의 기본 정오는 지정 unit 단위. 한 페이지 안 문항별 세부 채점은 후속 확장 가능.
- PostgreSQL·React·Fastify 등은 기본 제안이며 기존 저장소가 있으면 호환성을 평가.

## C. 당장 개발을 막지 않는 미결정

| 결정 | 개발 중 기본값 | 언제 확정할지 |
|---|---|---|
| 최초 태블릿 모델·OS | iPad Safari+펜, Android Chrome+펜을 목표로 명세 | M2~M4 실기기 검증 전 |
| 학생 입장 방식 | 강사 발급 학생별 단기 토큰/페어링 | 현장 시범 전 |
| 동영상 호스팅 | private 업로드 파일을 기본 | 실제 콘텐츠 등록 전 |
| 정답 공개 정책 세부 | 완료 후 현재 단위만 공개 | M2 현장 검토 |
| 교재 판본·페이지 매핑 | 파일 버전·PDF 물리 페이지 고정 | 실제 교재 등록 시 |
| 대체학습 소진 처리 | 강사 경보 + 명시적 대기 | 시범 중 |
| 저장·보존 기간 | 자동 삭제 없음, 학원 권한 내 보관 | 상용화 전 |
| 외부 호스팅·비용 | 로컬 DB/저장소 어댑터 | 테스트 배포 시 |
| 학생·강사 개인정보 범위 | 운영에 필요한 최소 식별정보 | 실사용 등록 전 |

제품 핵심이 아니라 세부 기술 선택인 질문을 반복해 개발을 멈추지 않는다. 최신 사용자 지시가 생기면 이 표를 갱신한다.

## D. 참고 HTML에서 버릴 가정

- 역할 버튼을 누르면 바로 학생/강사/원장이 되는 방식은 개발 시연 전용이다.
- 하나의 localStorage/IndexedDB 안에서 화면을 바꾸는 것은 기기 간 실시간 통신이 아니다.
- 고정 6단계와 6명의 학생은 seed 예시다. 실제 자유 블록/실제 명단으로 교체한다.
- 초기 ‘오답 복습’ 대체 자료는 최신 새 문제 요구와 다를 수 있다. 코드 문구보다 A의 확정 요구사항을 따른다.
- 브라우저 DOM 전체 재생성과 전역 변수 중심 구조는 실시간 필기 앱 구조로 재사용하지 않는다.
- 베이스64 PDF 엔진/이미지 내장은 단일 파일 전달을 위한 임시 방식이다.
- 프로토타입의 ‘이 브라우저에 저장’은 서버 내구성·권한·백업을 보증하지 않는다.
- 테스트된 로직과 미검증 UI/실기기를 구분한다. 기존 HTML의 전체 시각·터치 검수는 완료되지 않았다.

## E. ADR 기록 양식

```
ADR 번호 / 날짜:
문제:
선택한 방법:
대안과 선택 이유:
제품 요구사항에 미치는 영향:
검증/되돌리기 방법:
상태: 제안 / 채택 / 대체됨
```

### ADR-001 / 2026-10-27: 구현 착수 전 문서 정합성 보완

- 문제: M0 착수 전 검토에서 구현 시 해석이 갈리는 항목 5건을 발견했다. (1) 정답 저장 API가 블록 단위라 unit별 정답(05)과 불일치, (2) Idempotency-Key 본문 불일치·입력 검증 실패에 대한 오류 코드 부재, (3) plan_blocks 정책 컬럼의 허용값 미정의, (4) users에 로컬 인증 필드 부재, (5) 03의 ‘학생 간편 입장’ 표현이 04의 학생별 토큰 기본안과 어긋남.
- 선택한 방법: 06의 정답 API를 `PUT /block-versions/:id/units/:unitId/answer`로 변경. 06 오류 코드에 VALIDATION_FAILED, IDEMPOTENCY_CONFLICT 추가. 05 plan_blocks에 progression_policy SELF_PROCEED/TEACHER_CHECK, wrong_policy ALLOW_REVISE/WAIT_TEACHER, teacher_check_rule NONE/ON_WRONG/ALWAYS 명시. 05 users에 email(unique)·password_hash·status 명시. 03 로그인 행을 학생별 입장 토큰/페어링으로 수정. 08 M1의 시드 배정 항목에 ‘계획 UI 없이 DB 시드로만’ 명시.
- 대안과 선택 이유: M3에서 API를 바꾸는 방안은 M1 클라이언트 재작업을 유발하므로 지금 통일. 정책 열거형은 01 R02·02 §4의 서술을 그대로 값으로 옮긴 것이며 새 요구를 추가하지 않았다.
- 제품 요구사항에 미치는 영향: 없음. 사용자 확정 조건(A절)은 변경하지 않았다. 열거형 명칭은 M3 구현 시 조정 가능하며 의미는 유지한다.
- 검증/되돌리기 방법: 마이그레이션·OpenAPI 스키마가 이 값을 그대로 사용하는지 M1·M3 테스트에서 확인. 되돌릴 경우 이 ADR을 ‘대체됨’으로 표시하고 해당 문서를 함께 수정한다.
- 상태: 채택


### ADR-002 / 2026-10-27: 로컬 객체 저장소를 MinIO 대신 RustFS로

- 문제: 04의 기본안은 MinIO였으나 2026-10-27 기준 Docker Hub `minio/minio`와 quay.io 공개 이미지를 받을 수 없다(pull access denied).
- 선택한 방법: RustFS 1.0.4(Apache-2.0, S3 호환)를 docker-compose에 사용. AWS SDK v3로 버킷 생성·CORS·presigned PUT/GET·익명 거부·만료 URL 거부를 실제로 확인했다.
- 대안과 선택 이유: bitnamilegacy/minio(동결, 업데이트 없음), SeaweedFS(설정 복잡), adobe/s3mock(테스트용). 유지보수 중이고 S3 API 호환이 확인된 RustFS를 택했다. API는 S3 SDK만 쓰므로 공급자 교체가 쉽다.
- 제품 요구사항에 미치는 영향: 없음. private 저장소·짧은 서명 URL 요구는 그대로 충족한다.
- 검증/되돌리기 방법: 통합 테스트의 자산 파이프라인(M1)이 S3 계약만 사용하는지 확인. 되돌릴 경우 compose 서비스만 교체한다.
- 상태: 채택

### ADR-003 / 2026-10-27: TypeScript 5.9 고정, 통합 테스트 위치, 인증 세션 방식

- 문제: (1) npm 최신 TypeScript는 7.0.2이나 typescript-eslint 8.72가 6.1 미만만 지원한다. (2) 10의 구조는 tests/integration을 별도 패키지로 두었으나 api 내부 모듈을 직접 import하는 편이 단순하다. (3) 04는 세션 방식의 세부를 정하지 않았다.
- 선택한 방법: (1) `typescript@~5.9.3` 고정. (2) 통합 테스트는 `apps/api/test/integration`, E2E는 `tests/e2e`. (3) 교사·원장은 서버 저장 세션(auth_sessions, 12시간, sha256 해시만 저장) + HttpOnly·SameSite=Lax 쿠키. 변경 요청은 `X-Requested-With: chakchak` 헤더와 Origin 허용 목록을 검사. 학생은 강사 발급 토큰(해시 저장)을 교환해 같은 토큰을 쿠키로 보유. 로그인·세션 확인은 RLS의 `app.actor_kind = 'AUTH'` 컨텍스트에서만 인증 테이블에 접근한다.
- 대안과 선택 이유: JWT는 철회가 어려워 제외. 동기 토큰(CSRF 토큰 쿠키)보다 커스텀 헤더 방식이 단순하고 SPA에 충분하다.
- 제품 요구사항에 미치는 영향: 없음.
- 검증/되돌리기 방법: auth.test.ts, tenant-context.test.ts. TS 7은 typescript-eslint 지원 시 재평가.
- 상태: 채택

## F. 기술 참고 자료

설계 시 확인한 1차 자료. 버전/배포 API는 구현 당시 다시 확인한다.

- [PDF.js 공식 예제](https://mozilla.github.io/pdf.js/examples/)
- [PDF.js 배포](https://github.com/mozilla/pdfjs-dist)
- [React useRef](https://react.dev/reference/react/useRef)
- [React useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)
- [Fastify WebSocket](https://github.com/fastify/fastify-websocket)
- [PostgreSQL Row Security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)

외부 문서는 라이브러리 사용 근거다. 사용자 확정 요구사항의 출처는 이 프로젝트 대화이며, 효과/수익/법적 사용 권한을 외부 문서로 입증했다고 해석하지 않는다.
