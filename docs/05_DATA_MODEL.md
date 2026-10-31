# 05. 논리 데이터 모델

초기 구현의 기준 모델이다. SQL·마이그레이션은 Claude Code가 작성하고 실제 DB로 검증한다. 명칭은 변경 가능하나 아래 관계·불변 조건은 유지한다.

## 1. 공통 규칙

- 식별자 UUID, 시각 timestamptz(UTC), 화면 표시 Asia/Seoul. 수업 날짜는 학원 시간대 기준 date로 별도 관리.
- tenant 소유 행에 academy_id, created_at, updated_at. 변경 경쟁이 있는 aggregate에 revision bigint.
- JSONB는 블록 설정·정규화된 기하정보·이벤트 payload·획 points 등 유연한 구조에 사용한다. 핵심 FK·상태·대기 시각을 JSON 하나에 숨기지 않는다.
- 공개 URL을 영구 저장하지 않는다. asset_id와 private object key를 저장한다.
- 학원 범위를 가로지르는 FK를 DB에서 막는다. 예: (academy_id, plan_id)→student_plans(academy_id,id).
- 배정/수행이 있는 자료는 보관 처리. 삭제가 필요하면 참조와 데이터 정책에 맞춰 별도 절차를 만든다.

## 2. 주체·수업

| 엔티티 | 주요 필드/관계 |
|---|---|
| academies | id, name, timezone |
| users | email(unique), password_hash, display_name, status. 로컬 계정 인증 기본안. 학원 소속은 membership |
| memberships | academy_id, user_id, role DIRECTOR/TEACHER, status |
| students | academy_id, id, display_name, grade, status |
| student_access_sessions | academy_id, student_id, token_hash, expires_at, revoked_at, device_id |
| classes | academy_id, name, class_type INDIVIDUAL, 정원 |
| class_teachers | class_id, teacher_membership_id, 권한 기간 |
| class_enrollments | class_id, student_id, 시작/종료일 |
| lesson_sessions | class_id, teacher_membership_id, local_date, starts_at, duration_minutes, status |
| session_students | session_id, student_id, attendance, 목표 결과 |
| student_plans | session_student_id, feedback_manual, required_goal, optional_goal, start_activity, status DRAFT/PUBLISHED, revision |
| plan_blocks | plan_id, ordinal, block_version_id, selected_units, estimated_minutes, progression_policy SELF_PROCEED/TEACHER_CHECK, wrong_policy ALLOW_REVISE/WAIT_TEACHER, teacher_check_rule NONE/ON_WRONG/ALWAYS |
| teacher_schedule | session_id, student_id, plan_block_id, planned_start, planned_minutes, ordinal |
| session_summaries | session_student_id(unique), completed_range, unresolved_notes, rpm_homework, next_start, finalized_by_membership_id, finalized_at, revision |
| support_requests | session_id, student_id?, note, created_by_membership_id, created_at, acknowledged_by_membership_id?, acknowledged_at?, response? |

학생별 과거 수업은 새 계획에 덮어쓰지 않는다. 복사한 계획은 새 ID와 새 배정이며 이전 수행 기록을 재사용하지 않는다.

## 3. 콘텐츠와 버전

| 엔티티 | 주요 필드/관계 |
|---|---|
| assets | academy_id, kind, object_key, mime, size_bytes, sha256, status UPLOADING/READY/FAILED, created_by |
| textbooks | academy_id, title, grade, subject, edition_label |
| textbook_versions | textbook_id, source_pdf_asset_id, version, page_count, immutable_at |
| learning_topics | academy_id, name, parent_topic_id |
| student_topic_coverage | student_id, topic_id, verified_by_teacher, verified_at |
| problem_sources | academy_id, stable_problem_id, textbook_version_id?, page_index?, rotation, crop_rect, crop_asset_id, topic_ids, content_fingerprint |
| block_templates | academy_id, kind, title, archived_at, created_by |
| block_versions | template_id, version, title_snapshot, config, status DRAFT/PUBLISHED, published_at, created_by |
| block_units | block_version_id, ordinal, label, unit_kind PROBLEM/PAGE/GROUP, background_asset_id, logical_width, logical_height |
| unit_problems | unit_id, problem_source_id, ordinal |
| answer_keys | unit_id, ink_document_id?, image_asset_id?, status, answer_version |

**block_units는 학생이 실제로 다루는 화면·채점 단위**다. 한 문제든 독립 세트 안의 페이지든 공통 인터페이스로 처리한다.

**problem_sources의 stable_problem_id는 학생의 문제 노출 이력을 연결하는 기준**이다. 동일 PDF 문항을 다른 블록에서 재사용할 때 같은 원본 ID를 참조한다. 수정된 설명·손글씨 답만으로 ‘미학습 새 문제’가 되지 않는다.

PDF page_index는 저장 시 0-based로 통일하고 UI/API 표시는 명시한다. printed_page_label은 선택 문자열. API는 이름에 index/number를 구분한다.

게시된 block_version·unit·answer는 불변. 정답 수정은 새 버전을 만들고 미래 계획에 적용한다. 진행 중 배정의 교체는 명시적 재배정 이력으로 남긴다. 기존 학생 attempt는 원래 버전을 유지한다.

## 4. 수행·질문·대체학습

| 엔티티 | 주요 필드/관계 |
|---|---|
| block_executions | session_student_id, plan_block_id?, fallback_assignment_id?, block_version_id, status, started_at, completed_at |
| unit_executions | block_execution_id, block_unit_id, status, current_attempt_id, started_at, completed_at |
| attempts | unit_execution_id, attempt_no, ink_document_id, self_result NULL/CORRECT/INCORRECT, teacher_result, completion_requested_at, answer_revealed_at |
| help_requests | student_id, session_id, unit_execution_id, attempt_id, request_kind HELP/REVIEW, context_snapshot, status, requested_at, acknowledged_at, promised_at, service_started_at, resolved_at |
| teaching_interventions | session_id, teacher_membership_id, student_id, help_request_id?, started_at, ended_at, result |
| fallback_policies | plan_id 또는 plan_block_id(정확히 하나), trigger ON_HELP_WAIT/MANUAL_ONLY, auto_enabled, exhausted_behavior, exhausted_at, revision |
| fallback_candidates | policy_id, block_version_id, selected_unit_ids?, priority, teacher_verified_prior_learning, range_tag |
| fallback_assignments | session_student_id, kind NEW/RESUME, resumes_assignment_id?, origin_help_request_id?, origin_block/unit_execution_id?, resume_pointer, chosen_block_version_id, chosen_unit_id, status RESERVED/ACTIVE/COMPLETED/PAUSED/RETURNED/CANCELED, reserved/rendered/started/completed/paused/returned/canceled_at, return_command_id, return_requested_at, return_applied_at. 학생당 RESERVED/ACTIVE 하나 |
| problem_reservations | student_id, stable_problem_id, fallback_assignment_id, reserved_at, released_at, release_reason CANCELED/EXPOSED. 활성 예약은 (student, problem) 유일 |
| problem_exposures | student_id, stable_problem_id, source PLAN/FALLBACK, unit_execution_id, first_rendered_at, first_started_at, first_completed_at. (student, problem) 유일 |
| learning_events | session_id, student_id?, actor_id, type, payload_version, payload, occurred_at, received_at, idempotency_key |

`fallback_policies`의 범위는 plan 전체 또는 plan_block 하나 중 하나만 허용한다. block_execution도 정상 계획 또는 대체 배정 중 정확히 하나에 연결한다.

문제 예약은 동시 배정 방지용이다. 표시되지 않은 예약 취소는 해제할 수 있지만 실제 노출 이력은 취소로 지우지 않는다. 미완료 문제 이어하기는 해당 unit_execution을 재개하며 새 노출을 만든 것처럼 기록하지 않는다.

help_requests의 origin 단위·attempt는 대체학습으로 바뀌지 않는다. 새로운 문제의 질문은 새 요청을 만든다. `resume_pointer`에는 원래 execution/unit/attempt, canvas page, viewport, 이전 상태를 저장한다.

## 5. 필기와 동기화

| 엔티티 | 주요 필드/관계 |
|---|---|
| ink_documents | academy_id, purpose ANSWER/ATTEMPT, logical_width/height, background_asset_id?, latest_seq, snapshot_seq |
| ink_layers | document_id, layer_kind STUDENT/TEACHER/ANSWER, owner_membership_or_student, permissions |
| ink_operations | document_id, layer_id, operation_id, client_id, client_seq, server_seq, operation_type, stroke_id, chunk_index?, payload, received_at |
| ink_snapshots | document_id, layer_id, up_to_seq, object_asset_id or compressed_payload, checksum |
| document_write_leases | document_id, layer_id, holder_kind MEMBER/STUDENT, holder_session_id(로그인 세션 또는 기기 세션), holder_label, device_id?, acquired_at, renewed_at, expires_at, revision. unique(document_id, layer_id). 보유자가 바뀌면 id가 바뀐다 |
| command_receipts | academy_id, actor_id, idempotency_key, command_type, request_hash, response, created_at |
| audit_events | academy_id, actor_id, action, target_type/id, before_revision, after_revision, created_at |

answer용 ink는 학생 풀이 document와 분리한다. 학생에게 전체 teacher answer document를 일반 구독으로 열지 않는다. 같은 화면에 보이는 원본·필기·첨삭은 저장 및 권한이 서로 다르다.

## 6. 제약·인덱스 기본안

- unique(academy_id,user_id) on memberships; 학생 접속 토큰 해시 unique.
- unique(session_id,student_id) on session_students.
- unique(plan_id,ordinal) on plan_blocks. 재정렬은 트랜잭션 처리.
- unique(template_id,version), unique(block_version_id,ordinal), unique(unit_execution_id,attempt_no).
- unique(document_id,operation_id), unique(document_id,server_seq), 필요 시 unique(document_id,layer_id,client_id,client_seq).
- unique(academy_id,actor_id,idempotency_key) on command_receipts. 같은 key/다른 payload는 409.
- unique(academy_id,student_id,stable_problem_id) on exposures 및 활성 reservations 정책. 예약과 노출 검사는 동일 트랜잭션에서 잠금/제약으로 보호.
- 같은 학생·단위의 활성 도움 요청 중복 방지 partial unique. 강사당 열린 지도 intervention 하나에 partial unique.
- 도움 대기 조회: (academy_id,session_id,status,requested_at). 상태가 열린 요청 partial index도 고려.
- 순회/기록: (academy_id,session_id,student_id), (academy_id,student_id,occurred_at).
- ops catch-up: (document_id,server_seq). FK 참조 컬럼과 실제 WHERE/JOIN 경로에 인덱스 검토.

RLS·FK·인덱스는 초기 마이그레이션에서 구현하고 테스트한다. ‘나중에 다중 학원화’하면서 tenant를 일괄 보충하는 구조로 시작하지 않는다.
