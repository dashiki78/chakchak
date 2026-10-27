# 04. 기술 기본안과 저장·동기화

이 문서의 기술 선택은 사용자 확정 조건이 아닌 **개발 시작용 기본안**이다. 기존 저장소가 없다면 이 안으로 시작한다. 프레임워크 변경이 제품 요구사항을 바꾸지는 않는다. 호환 버전은 구현 시 공식 문서·런타임으로 검증하고 lockfile에 고정한다.

## 1. 기본 구성

| 영역 | 기본안 | 이유 |
|---|---|---|
| 프런트엔드 | React + TypeScript + Vite | 관리 화면과 펜 캔버스 중심 웹 앱 |
| 서버 | Node.js LTS + TypeScript + Fastify | HTTP API와 지속 WebSocket 연결을 한 배포 단위에서 시작 |
| DB | PostgreSQL | 관계·이력·트랜잭션·학원별 데이터 분리 |
| DB 접근 | node-postgres와 버전 관리 SQL 마이그레이션 | 명시적 트랜잭션·RLS 컨텍스트; 마이그레이션 도구는 M0에서 선택 |
| 파일 | private S3 호환 객체 저장소 | PDF, 크롭 원본, 영상, 이미지 미리보기 |
| 로컬 개발 | Docker Compose의 Postgres + S3 호환 저장소 | 실제 자격증명 없이 재현 가능한 개발 |
| PDF | Mozilla PDF.js + matching worker | 브라우저 렌더·영역 선택 |
| 필기 | Canvas 2D + Pointer Events + 벡터 획 모델 | 문제 위 자유 필기, 확대·레이어·복원 |
| 실시간 | @fastify/websocket | 인증된 수업·풀이 채널 |
| 로컬 임시 저장 | IndexedDB | 미전송 획·상태 명령 outbox |
| 검증 | 단위 테스트 + API/DB 통합 + 브라우저 E2E | 상태 전이·권한·동기화·주요 사용자 흐름 |

프로덕션 저장소 공급자와 호스팅은 미정. 로컬은 교체 가능한 어댑터를 쓴다. 공급자를 확정하려고 개발 전체를 멈추지 않는다. 처음부터 마이크로서비스·Redis·메시지 브로커를 필수로 두지 않는다.

```
apps/web                 React UI, crop, ink, local outbox
apps/api                 auth, HTTP, WebSocket, domain commands
packages/contracts       schemas, event types, error codes
packages/domain          workflow rules and pure functions
packages/ink             geometry, operations, snapshots
db/migrations            schema, constraints, RLS, indexes
tests                    integration, E2E, fixtures
docs                     requirements, ADR, operational notes
```

## 2. 저장의 기준

- DB: 계정·학원·수업·블록 버전·상태·획 operation·개입 이벤트.
- 객체 저장소: PDF 원본, 크롭 이미지, 영상, 획 미리보기/압축 스냅샷.
- IndexedDB: 네트워크가 끊겼을 때의 임시 복사본. 서버 원장 역할 아님.
- localStorage: 화면 취향 등 저위험 소량 설정만. 문제 이미지·학생 풀이의 유일한 저장소로 사용하지 않는다.

획은 매 포인트마다 전체 PNG를 서버로 보내지 않는다. 벡터 operation과 증분 이벤트를 저장하고 이미지 썸네일은 파생 산출물로 생성한다.

## 3. PDF·이미지 파이프라인

업로드 의도 생성→권한·크기·종류 검증→private upload→서버에서 존재·실제 형식·해시 검증→asset READY→교재 버전 생성.

크롭은 회전된 렌더 viewport 기준의 normalized rect와 회전 값을 저장한다. PDF 원본 페이지의 point 좌표로 변환할 수 있어야 한다. 미리보기 캔버스 크기가 달라도 재생성 결과가 일치해야 한다. rect만 저장하지 말고 당시의 교재 버전·회전·크롭 이미지도 고정한다.

배경 문제 이미지를 만든 다음 학생 문서에는 그 이미지와 논리 좌표계를 연결한다. 학생에게 교재 PDF 전체를 내려주면 미배정 문제·정답 페이지가 노출될 수 있으므로 학생은 배정된 crop/page asset만 받는다.

PDF 렌더러와 worker 버전을 일치시킨다. PDF 안의 스크립트/첨부 실행은 허용하지 않는다. 초기 렌더 엔진을 HTML 안에 수 MB base64로 넣는 시연 구조는 실제 앱에 복사하지 않는다. 정적 빌드 에셋으로 관리한다.

## 4. 펜과 동기화

### 로컬 반응
pointer 이벤트→논리 좌표 변환→즉시 Canvas 표시→획을 IndexedDB에 주기적으로 기록→서버 전송. 필기 포인트마다 React 전체 트리를 다시 그리지 않는다. 스크롤·확대 변환과 문서 좌표를 분리한다.

### 획 모델
각 획은 strokeId, owner, layer, tool, color, width, points를 가진다. points는 x/y와 선택 pressure/t를 포함한다. points의 x/y는 문서 논리 좌표이며 CSS px나 devicePixelRatio가 아니다.

학생 레이어와 교사 레이어별 operation stream을 사용한다. 지우기는 기본 ‘획 지우기’로 구현하며 선택된 자기 레이어 strokeId를 tombstone 처리한다. 되돌리기는 삭제·복원 operation으로 이력에 남긴다. 원본 bitmap이나 다른 작성자 레이어를 지우지 않는다. 픽셀 지우개 고도화는 후순위다.

### 전송·ACK
펜을 떼기 전에도 증분을 100~250ms 단위로 묶어 전송할 수 있다. 이는 목표값이며 측정 후 조정한다. 포인트 청크는 strokeId/chunkIndex로 중복 제거한다. 미완성 획도 재접속 시 복구할 수 있도록 명세한다.

서버는 권한·순서·크기를 검증하고 DB 커밋 후 ACK한다. ACK에는 doc/layer/serverSeq와 accepted operation IDs를 포함한다. 타 클라이언트 반영 실패는 문서 seq 비교와 catch-up으로 복구한다. 서버 커밋 직후 브로드캐스트 전에 죽어도 기록은 유실되지 않는다.

네트워크 단절 시 로컬 저장은 계속한다. reconnect 후 마지막 ACK 이후 outbox 재전송, 중복 제거, 최신 snapshot+이후 ops 수신. 선형화가 필요한 상태 명령에는 expectedRevision을 사용한다. 충돌을 last-write-wins로 조용히 덮어쓰지 않는다.

한 학생이 두 기기에서 같은 답안을 동시에 쓰는 것은 MVP에서 허용하지 않는다. 서버 lease로 활성 작성 기기를 정하고 두 번째 기기는 읽기 전용 또는 명시적 인계. 교사와 학생은 별도 레이어이므로 함께 쓰기 가능하다.

## 5. 인증과 권한

기본안: 교사·원장은 학원 소속 계정, 학생은 강사가 시작한 수업에 연결된 단기 입장 자격증명. 학원 공용 코드만으로 전체 학생에 접근하지 않는다. 학생별 추측 어려운 입장 토큰/기기 페어링과 만료·재발급을 구현한다. 이름 목록에서 임의로 학생 역할을 선택하는 것은 dev 시드 전용이다.

웹과 API는 같은 사이트 아래 제공하고 HttpOnly/Secure 쿠키 세션을 기본으로 한다. 변경 요청의 CSRF, WebSocket Origin·세션 만료를 검증한다. websocket 연결 인증만으로 모든 문서 구독·쓰기 권한이 생기지 않는다. 메시지마다 대상 권한을 검증한다.

학생은 본인 배정/풀이만, 교사는 담당 수업과 학원 자료 권한 범위만, 원장은 자기 학원 운영 범위만 읽는다. 정답은 별도 asset/API로 제공하고 채점 전 응답·구독·미리보기에 포함하지 않는다.

## 6. DB 분리

학원 소유 테이블은 academy_id NOT NULL. 참조는 학원도 함께 검증하는 FK/unique 구조를 사용한다. RLS 정책을 활성화하고 앱 런타임은 비소유·비BYPASS 역할을 사용한다. 필요한 경우 FORCE RLS. migration은 별도 관리 계정이다.

DB 연결은 풀을 사용하되 tenant/user context는 트랜잭션 로컬로 설정한다. 컨텍스트 없는 접근은 거부한다. API의 역할/담당 검증을 RLS 대신 생략하지 않는다. 서비스 작업·업로드 완료·백업 작업도 대상 학원을 명시한다.

## 7. 운영·확장

MVP는 단일 API 프로세스로 시작하되 서버 재시작 후 상태가 복구돼야 한다. 다중 프로세스 운영은 브로드캐스트 fan-out 설계를 추가한 후 지원한다. 단일 인메모리 WebSocket registry를 다중 서버 지원으로 홍보하지 않는다.

private 객체·DB의 일관된 백업과 복원 절차를 문서화하고 실험한다. RPO/RTO·보존 기간·유료 호스팅·고객사 계약은 상용화 전 결정한다. 초기에는 자동 삭제하지 않고 명시적 보관 상태로 운영한다.

## 8. 참고 근거

- [PDF.js 공식 예제](https://mozilla.github.io/pdf.js/examples/): viewport/Canvas 렌더를 기반으로 크롭 좌표를 일관되게 처리한다.
- [React useRef](https://react.dev/reference/react/useRef): 변경 자체가 재렌더를 일으키지 않는 참조는 필기 엔진의 mutable 상태에 적합하다.
- [Fastify WebSocket](https://github.com/fastify/fastify-websocket): upgrade 이전 인증과 연결 이후 메시지 오류 처리를 구분한다.
- [PostgreSQL RLS](https://www.postgresql.org/docs/current/ddl-rowsecurity.html): 테이블 소유자·BYPASS 역할의 예외를 고려해 런타임 권한을 설계한다.

이 조합은 제품 특성에 대한 설계 제안이며 위 문서가 착착의 성능이나 적합성을 보증하는 것은 아니다.
