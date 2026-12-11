# SPEC

3절(문서 유형과 필드)과 4절(검증 규칙)은 확정했습니다. 가안 표시가 있는 항목은 기준선 측정 후 확정합니다.

## 1. 사용자와 기능

| ID | 역할 | 기능 |
| --- | --- | --- |
| F-01 | 업로더 | 서류 업로드(PDF 또는 이미지), 처리 상태 조회 |
| F-02 | 시스템 | 민감 필드 마스킹, 문서 유형 분류 |
| F-03 | 시스템 | 구조화 추출과 필드별 신뢰도 산출 |
| F-04 | 시스템 | 규칙 검증과 사유 코드 부여 |
| F-05 | 시스템 | 신뢰도와 한도 기준 자동 승인 또는 검수 큐 분기 |
| F-06 | 검수자 | 원본과 추출값 비교, 금액 수정, 중복 확인, 보완 요청, 승인, 반려 |
| F-07 | 시스템 | 승인 건 모의 ERP 반영(MCP 도구 호출) |
| F-08 | 관리자 | 임계값, 자동 승인 한도, 권한 관리 |
| F-09 | 관리자 | 대시보드(처리율, 검수 대기, 비용, 처리 시간) |
| F-10 | 관리자 | 감사 로그 조회 |
| F-11 | 관리자 | 평가 실행과 평가 리포트 조회 |

## 2. MVP 범위와 제외 범위

MVP는 보험 청구 한 흐름이 업로드부터 승인과 모의 시스템 반영까지 끝까지 도는 것으로 한정합니다. 회계 인보이스는 도메인 어댑터로 후순위에 둡니다.

제외 범위: 실제 개인정보와 실제 의료기록, 모바일 앱, 실시간 협업, 다국어, 모델 파인튜닝과 자체 OCR 엔진, 안드로이드 에뮬레이터 등 무거운 실행 환경

## 3. 문서 유형과 필드

청구 유형은 통원 진료비 청구 1종으로 시작합니다.

| 문서 유형 | 필드 |
| --- | --- |
| 보험금 청구서 | 청구인, 청구일, 청구 금액, 지급 계좌 예금주 |
| 진료비 세부내역서 | 의료기관, 진료일, 항목(명칭, 금액), 합계 |
| 진료비 영수증 | 의료기관, 진료일, 환자명, 납부 금액 |
| 통장 사본 | 예금주, 마스킹된 계좌번호 |

### 3.1 추출 스키마

packages/schema의 Zod 스키마가 기준이며 `type` 필드로 문서 유형을 판별합니다.

| type | 필드 키 |
| --- | --- |
| CLAIM_FORM | claimant, claimDate, claimAmount, accountHolder |
| ITEMIZED_BILL | hospital, treatmentDate, items[{ name, amount }], total |
| RECEIPT | hospital, treatmentDate, patientName, paidAmount |
| BANK_COPY | accountHolder, maskedAccountNumber |

| 값 형식 | 규칙 |
| --- | --- |
| 금액 | 원 단위 0 이상 정수 |
| 날짜 | ISO 8601 날짜 문자열(YYYY-MM-DD), 존재하지 않는 날짜 거부 |
| 이름과 기관명 | 앞뒤 공백 제거 후 1자 이상 |
| 마스킹된 계좌번호 | 숫자, 하이픈, `*`만 허용하고 `*`를 1개 이상 포함 |

- 위 필드는 모두 필수 키입니다. 키가 빠지면 스키마 위반으로 보고 추출을 재시도합니다.
- 모델이 읽지 못한 값은 `null`로 둡니다. 빈 문자열이나 0으로 대체하지 않습니다. `null` 필드는 신뢰도 0으로 계산해 검수 큐로 보냅니다.
- 필드 간 관계(합계 일치, 날짜 선후)는 스키마가 아니라 4절 검증 규칙에서 판정합니다. 불일치 서류도 스키마는 통과해야 규칙이 사유 코드를 붙일 수 있습니다.

## 4. 검증 규칙

| ID | 규칙 | 위반 시 |
| --- | --- | --- |
| R-01 | 세부내역 합계와 청구 금액 일치 | 검수 큐 |
| R-02 | 필수서류 세트 확인(청구서, 세부내역서, 영수증) | 검수 큐 또는 보완 요청 |
| R-03 | 중복 청구(해시 또는 핵심 필드 조합 일치) | 검수 큐 |
| R-04 | 진료일이 청구일과 같거나 이전이고 청구일이 진료일로부터 청구 기한 이내 (가안: 3년, 보험금 청구권 소멸시효 기준) | 검수 큐 |
| R-05 | 청구 금액이 자동 승인 한도 이하 (가안: 1,000,000원) | 검수 큐 |
| R-06 | 청구서 청구인과 영수증 환자명 일치 | 검수 큐 |
| R-07 | 세부내역서와 영수증의 의료기관 일치 | 검수 큐 |

### 4.1 규칙 판정 상세

규칙 엔진은 `apps/api/src/rules`의 순수 함수이며 DB 없이 단위 테스트합니다. VALIDATE 단계가 입력을 모아 넘기고 결과를 validations에 기록합니다.

- 입력: claim 문서 목록(document_id, file_hash, 유형, 규칙 값), 분류 실패 문서 수, R-03용 앞선 claim 문서 목록, 설정(청구 기한, 자동 승인 한도). 규칙 값은 1회차 추출값이고 1회차가 스키마 위반이면 2회차 값입니다(7.5). 같은 유형이 2건 이상이면 규칙 값이 있는 첫 문서를 씁니다.
- 결과: 규칙마다 `{ ruleId, applicable, passed, code, evidence, detail }`. applicable=false(판정 불가)면 passed=true입니다. code는 위반 세부 사유이고 evidence는 문제가 된 문서와 필드 목록 `{ documentId, type, field, value }`입니다. 분기 사유 코드(7.5)는 규칙 ID이고 세부 code와 근거는 validations.detail과 VALIDATE 단계 결과에 남깁니다.
- 판정 불가: 규칙에 필요한 서류가 없거나 값이 null이면 판정 불가입니다. 빠진 서류는 R-02가, null 값은 NULL_FIELD 분기가 따로 잡습니다.
- 이름과 기관명 비교(R-03 키, R-06, R-07)는 앞뒤 공백과 내부 공백을 모두 지운 뒤 완전 일치로 봅니다. 모델이 "홍 길순"처럼 띄어 읽어도 같은 값으로 보기 위해서입니다.

| ID | 판정 | 세부 사유 code | 근거 필드 | 기록 문서 |
| --- | --- | --- | --- | --- |
| R-01 | 세부내역서 항목 합계 = 청구서 청구 금액. total은 쓰지 않음 | TOTAL_MISMATCH | 세부내역서 items, 청구서 claimAmount | 청구서, 세부내역서 |
| R-02 | 청구서, 세부내역서, 영수증이 각 1건. 통장 사본은 필수 아님 | MISSING_DOCUMENT, TYPE_CONFLICT | 빠진 유형 또는 겹친 문서의 type | claim의 유형이 정해진 전 문서 |
| R-03 | 앞선 다른 claim과 같은 파일이거나 핵심 필드 키가 같음. 통장 사본 제외 | SAME_FILE, SAME_FIELDS | file_hash 또는 키 필드, 상대 claim과 문서 | claim의 유형이 정해진 전 문서 |
| R-04 | 진료일 <= 청구일 이고 청구일 <= 진료일 + 청구 기한 | TREATMENT_AFTER_CLAIM, DEADLINE_EXCEEDED | 청구서 claimDate, 세부내역서와 영수증 treatmentDate | 청구서, 세부내역서, 영수증 |
| R-05 | 청구서 청구 금액 <= 자동 승인 한도 | OVER_LIMIT | 청구서 claimAmount | 청구서 |
| R-06 | 청구서 청구인 = 영수증 환자명 | CLAIMANT_MISMATCH | 청구서 claimant, 영수증 patientName | 청구서, 영수증 |
| R-07 | 세부내역서 의료기관 = 영수증 의료기관 | HOSPITAL_MISMATCH | 세부내역서와 영수증 hospital | 세부내역서, 영수증 |

R-02 필수서류와 분류 실패, 오분류

- 필수 유형이 빠지면 MISSING_DOCUMENT입니다. claim에 분류 실패(CLASSIFY_FAILED) 문서가 있으면 빠진 서류가 그 문서일 수 있으므로 detail.cause=`UNCLASSIFIED_PRESENT`, followUp=`REVIEW`(검수자가 원본 확인)로 두고, 없으면 cause=`NOT_SUBMITTED`, followUp=`REQUEST_INFO`(보완 요청 후보)로 둡니다. 두 경우 모두 지금은 검수 큐이며 보완 요청 흐름(WAITING)은 W6에서 followUp을 씁니다.
- 같은 유형이 2건 이상이면 TYPE_CONFLICT입니다. 실제로 두 번 낸 경우와 다른 서류가 그 유형으로 오분류된 경우를 엔진이 구분할 수 없으므로 검수 큐로 보냅니다.
- 오분류로 청구서나 세부내역서가 다른 유형이 되면 R-01은 판정 불가로 남지만, 빠진 유형(MISSING_DOCUMENT) 또는 겹친 유형(TYPE_CONFLICT)으로 R-02가 claim의 모든 문서에 사유를 남깁니다. 7.7에서 확인된, 오분류 시 R-01 사유가 빠지던 한계를 R-02가 대신 잡습니다.
- 한계: 필수 유형이 원래 빠진 claim에서 다른 서류가 바로 그 유형으로 오분류되면(예: 영수증 없는 claim의 통장 사본이 영수증으로 분류) 유형 구성은 정상으로 보입니다. 이 문서는 그 유형 스키마로 추출되어 null 필드가 생기므로 NULL_FIELD로 검수 큐에 가지만 R-02 사유는 붙지 않습니다.

R-03 중복 청구

- SAME_FILE: 이 claim보다 먼저 만들어진 다른 claim에 같은 file_hash 문서가 있습니다. 같은 파일을 새 claim으로 다시 올린 경우이며, 내용 단계 결과는 재사용하되(7.2) 청구는 중복으로 검수 큐에 보냅니다. 같은 claim 안에서 같은 파일이 두 번 들어오면 R-02 TYPE_CONFLICT가 잡습니다.
- SAME_FIELDS: 파일은 다르지만 claim 핵심 키 `청구인|진료일|청구 금액|의료기관`이 앞선 claim과 같습니다. 청구인과 청구 금액은 청구서, 진료일과 의료기관은 세부내역서 값이고 세부내역서가 없으면 영수증 값입니다. 키 값 중 하나라도 없으면 SAME_FIELDS는 판정 불가입니다. 다시 스캔하거나 다시 찍은 서류로 같은 청구를 내는 경우입니다.
- 통장 사본은 청구마다 같은 파일을 정상적으로 다시 내므로 SAME_FILE 비교에서 뺍니다.
- 근거에는 이 claim의 문서와 함께 상대 claim_id, document_id를 남깁니다.
- 한계: 비교 대상은 검증 시점에 추출이 끝난 앞선 claim입니다. 앞선 claim이 아직 처리 중이면 SAME_FIELDS 비교에서 빠지고, 나중에 검증되는 앞선 claim은 뒤 claim을 보지 않습니다. SAME_FILE은 업로드 시점에 기록된 file_hash로 보므로 처리 순서와 무관합니다.

R-04, R-05 설정값

| 환경변수 | 기본값 (가안) | 의미 |
| --- | --- | --- |
| RULE_CLAIM_DEADLINE_YEARS | 3 | R-04 청구 기한(년). 진료일 + N년 당일까지 통과, 2월 29일 + N년이 평년이면 3월 1일 |
| RULE_AUTO_APPROVE_LIMIT_KRW | 1000000 | R-05 자동 승인 한도(원). 같은 금액은 통과 |

- 진료일이 청구일과 같은 날이면 통과입니다. 세부내역서와 영수증의 진료일을 각각 판정하고 하나라도 어기면 위반입니다.
- 관리자 설정(settings) 우선 적용은 W6 설정 화면에서 다룹니다. 합성 생성기 기본값(packages/eval config)과 같은 값을 씁니다.

## 5. 데이터 모델

| 테이블 | 주요 컬럼 |
| --- | --- |
| users | id, name, role |
| claims | id, status, created_at |
| documents | id, claim_id(FK), type, status, file_hash, s3_key, masked_s3_key, created_at, updated_at |
| pipeline_steps | id, document_id(FK), step, content_hash, status, result(json), error, attempts, started_at, finished_at, created_at, updated_at |
| extractions | id, document_id, run_no, fields(json), field_confidence(json), model, prompt_version, created_at |
| validations | id, document_id, rule_id, passed, detail, created_at |
| review_tasks | id, document_id, priority, reasons(json), status, assigned_to, created_at, updated_at |
| decisions | id, document_id, decided_by, action, note, created_at |
| audit_logs | id, actor, action, document_id, model, prompt_version, input_hash, result(json), created_at |
| llm_calls | id, document_id, step, model, prompt_version, input_tokens, output_tokens, cost_usd, latency_ms, success, created_at |
| settings | key, value(json), updated_at (임계값, 자동 승인 한도) |
| eval_runs | id, dataset, threshold, metrics(json), cost, created_at |

claim 단위로 여러 문서를 묶는 claims 테이블을 두고 documents.claim_id를 외래키로 연결해 서류 세트 검증(필수서류, 중복)을 처리합니다.

### 5.1 열거형

| 이름 | 값 |
| --- | --- |
| UserRole | UPLOADER, REVIEWER, ADMIN |
| DocumentType | CLAIM_FORM(보험금 청구서), ITEMIZED_BILL(진료비 세부내역서), RECEIPT(진료비 영수증), BANK_COPY(통장 사본) |
| DocumentStatus | UPLOADED, MASKED, CLASSIFIED, EXTRACTED, VALIDATED, AUTO_APPROVED, NEEDS_REVIEW, APPROVED, REJECTED, POSTED, WAITING |
| ClaimStatus | OPEN, CLOSED |
| PipelineStepName | MASK, CLASSIFY, EXTRACT, VALIDATE, ROUTE, POST |
| StepStatus | RUNNING, SUCCEEDED, FAILED |
| ReviewStatus | OPEN, IN_PROGRESS, DONE |
| DecisionAction | APPROVE, REJECT, REQUEST_INFO, CORRECT_AMOUNT |

시스템은 사용자 역할이 아니며 감사 로그 actor에 `system`으로 기록합니다. documents.type은 분류 전에는 비어 있습니다.

### 5.2 인덱스와 제약

| 대상 | 종류 | 목적 |
| --- | --- | --- |
| documents.file_hash | 일반 인덱스 | 중복 청구 탐지(R-03). 같은 파일 재업로드를 기록해야 하므로 유니크가 아님 |
| pipeline_steps (content_hash, step) | 유니크 | 멱등 키. 내용으로만 결과가 정해지는 MASK, CLASSIFY, EXTRACT의 재실행 방지와 결과 재사용 |
| pipeline_steps (document_id, step) | 유니크 | 문서 단위 멱등 키. 청구 세트에 따라 결과가 달라지는 VALIDATE, ROUTE, POST 포함 전 단계 |
| extractions (document_id, run_no) | 유니크 | 2회 추출의 회차 중복 방지 |
| validations (document_id, rule_id) | 유니크 | 규칙별 결과 1건 |
| audit_logs.document_id | 일반 인덱스 | 문서별 감사 로그 조회. 문서 삭제와 무관하게 보존하도록 외래키를 두지 않음 |
| llm_calls.created_at | 일반 인덱스 | 월 누적 비용 합계(월 상한 확인) |
| llm_calls.document_id | 일반 인덱스 | 문서별 호출 조회. 평가 스크립트 호출은 문서가 없어 비워 두므로 외래키를 두지 않음 |

content_hash는 내용 단계에만 넣고 문서 단계에는 비워 둡니다. 계산식은 7.2를 따릅니다. Postgres 유니크 제약은 NULL끼리 충돌하지 않으므로 부분 인덱스 없이 두 멱등 규칙이 함께 성립합니다.

llm_calls는 감사 로그와 별도로 모델 API 호출 시도 1건마다 1행을 남깁니다. 형식 위반 재시도와 API 오류 재시도도 각각 1행입니다. success는 응답을 받고 Zod 검증까지 통과한 시도만 true이며, 응답은 받았지만 형식 위반이면 토큰과 비용은 기록하고 success=false, API 오류로 응답이 없으면 토큰과 비용을 0으로 둡니다. cost_usd는 USD 소수 6자리이며 월 상한 확인은 이 테이블의 UTC 월 합계로 합니다. 모의 제공자는 외부 호출이 없으므로 기록하지 않습니다.

## 6. 합성 데이터와 평가

- 합성 생성: 템플릿 기반으로 서류 세트를 코드로 생성합니다. 해상도 저하, 기울임, 표 병합 등 열화 변형을 3단계로 추가하고 오류(합계 불일치, 서류 누락, 중복)를 의도적으로 주입합니다.
- 공개 샘플: 공개 라이선스 영수증과 인보이스 샘플을 사용합니다. 라이선스는 착수 시 확인합니다.
- 정답 라벨: 서류당 필드값과 검증 결과(정상, 누락, 불일치, 중복)를 JSON으로 작성합니다.
- 평가셋 규모: 100건 이상, 정상과 오류 비율 고정, 열화 변형 포함. 공개 샘플 일부는 튜닝에 쓰지 않는 홀드아웃으로 분리합니다.
- 리포트: 열화 난이도별 점수를 따로 표기하고 임계값별 자동 처리율과 오류율 곡선을 포함합니다.

### 6.1 합성 생성기 구조

라벨 생성과 렌더링을 분리합니다. 라벨 생성기(packages/eval)는 시드만으로 청구 세트와 정답 라벨을 만드는 순수 함수이고, 렌더러는 그 라벨을 입력으로 서류 이미지를 그립니다. 렌더러가 없어도 라벨 생성기로 규칙 검증과 평가 스크립트를 개발할 수 있습니다.

- 결정성: 같은 시드와 설정이면 같은 결과를 냅니다. 세트별 난수는 시드, 시나리오, 시나리오 안 순번으로 파생해 다른 시나리오의 개수를 바꿔도 세트 내용이 유지됩니다(세트 ID 번호와 R-03이 고르는 원 세트는 바뀔 수 있음). 시나리오 외의 우연한 중복 키는 생성 시 다시 뽑습니다. 현재 시각과 전역 난수는 쓰지 않고 기준일(referenceDate)을 설정으로 받습니다.
- 가짜 값: 이름과 기관명은 음절 조합으로 만들고 계좌번호는 마스킹 형태로만 생성합니다. 실제 개인정보는 쓰지 않습니다.
- 검증: 모든 서류 필드는 @proofgate/schema 추출 스키마로, 세트 라벨은 packages/eval 라벨 스키마로 검증한 뒤 저장합니다. 정답 라벨에는 `null` 필드가 없습니다.
- 출력: `out/labels/{setId}.json`과 시드, 설정, 시나리오별 개수를 담은 `out/manifest.json`. 출력은 시드로 재생성할 수 있으므로 커밋하지 않습니다.

### 6.2 청구 세트 시나리오

정상 세트를 만든 뒤 위반 하나만 주입하는 단일 결함 방식입니다. 각 세트 라벨에는 기대 위반 규칙과 기대 분기를 남기며, 기대 분기는 추출이 정답과 같다고 가정한 규칙 기준 값입니다.

| 시나리오 | 내용 | 기대 위반 | 기대 분기 |
| --- | --- | --- | --- |
| NORMAL | 청구서, 세부내역서, 영수증, 통장 사본. 항목 합계, total, 납부 금액, 청구 금액 일치, 이름과 기관 일치, 기한과 한도 이내 | 없음 | AUTO_APPROVED |
| R-01 | 청구 금액만 항목 합계와 다름 | R-01 | NEEDS_REVIEW |
| R-02 | 세부내역서 또는 영수증 누락 | R-02 | NEEDS_REVIEW |
| R-03 | 앞선 정상 세트와 같은 서류 내용으로 다시 청구 (`duplicateOf`에 원 세트 기록) | R-03 | NEEDS_REVIEW |
| R-04 | 진료일이 청구일보다 늦음, 또는 청구일이 기한을 30일 이상 초과 | R-04 | NEEDS_REVIEW |
| R-05 | 모든 금액이 서로 일치하지만 한도 초과 | R-05 | NEEDS_REVIEW |
| R-06 | 영수증 환자명이 청구인과 다름 | R-06 | NEEDS_REVIEW |
| R-07 | 영수증 의료기관이 세부내역서와 다름 | R-07 | NEEDS_REVIEW |

- R-02에서 빠진 서류가 필요한 규칙(R-01, R-06, R-07)은 판정 불가로 보고 위반으로 세지 않습니다.
- 경계값 오판을 피하기 위해 위반 세트는 기준에서 충분히 떨어진 값으로 만듭니다.

### 6.3 서류 렌더링

HTML 템플릿과 Playwright(Chromium)로 PNG와 PDF를 만듭니다. canvas 직접 그리기와 비교했을 때 세부내역서 같은 표 레이아웃을 템플릿으로 쉽게 바꿀 수 있고, 웹 E2E 테스트에 쓸 예정인 Playwright를 함께 쓰므로 도구가 늘지 않습니다. 대가는 브라우저 설치 용량과 생성 속도이며 렌더링은 CI가 아니라 수동 생성 단계에서만 실행합니다. 열화 변형 중 표 병합은 템플릿에서, 해상도 저하, 기울임, 흐림, 노이즈, 대비 저하, 잘림은 이미지 후처리에서 적용합니다.

- 입력: `generateDataset` 결과를 그대로 씁니다. 라벨 생성과 같은 시드, 설정을 받아 같은 세트를 다시 만듭니다.
- 템플릿: 문서 유형 4종마다 하나씩, A4 크기로 그립니다. 화면에 보이는 값은 정답 라벨 값과 같고, 표기 규칙은 금액 `48,000원`(쉼표와 원), 날짜 ISO `2026-11-15`, 계좌번호는 라벨의 마스킹 문자열 그대로입니다. 금액 쉼표 제거 같은 정규화는 추출 단계의 책임입니다.
- 열화 단계: 단계별 파라미터는 시드, 문서 ID, 단계로 파생한 난수로 정해 같은 시드면 같은 값이 나옵니다. 노이즈도 같은 난수로 만듭니다.

| 단계 | 의미 | 파라미터 범위 |
| --- | --- | --- |
| L1 | 깨끗한 원본 | 변형 없음 |
| L2 | 스캔 느낌 | 기울기 0.4~1.2도, 흐림 시그마 0.5~0.9, 노이즈 표준편차 5~9, 해상도 배율 0.8~0.9 |
| L3 | 나쁜 품질 | 기울기 2~4도, 흐림 시그마 1.0~1.6, 대비 0.55~0.7, 노이즈 표준편차 12~18, 해상도 배율 0.55~0.7, 1~2변 여백 2~5% 잘림, 세부내역서 표 머리글 병합과 격자선 제거 |

- 잘림은 필드가 없는 여백에서만 일어나도록 템플릿 여백을 잘림 상한보다 넓게 둡니다. 보이는 값과 라벨이 어긋나지 않게 하기 위해서입니다.
- 열화 라이브러리: sharp(libvips)를 씁니다. 회전, 흐림, 대비, 크기 조절, 자르기, 합성을 모두 제공하고 빠릅니다. jimp는 순수 JS라 설치가 가볍지만 A4 해상도 수백 장에는 느리고, node-canvas는 네이티브 빌드 부담에 비해 열화 기능이 없으며, 브라우저 CSS 필터는 열화를 브라우저 없이 테스트할 수 없습니다. 플랫폼에 따라 출력 바이트가 다를 수 있으므로 결과는 해시가 아니라 크기와 파라미터로 검증합니다.
- 색상: L1 PNG는 컬러 원본이고, L2와 L3 PNG는 스캔본처럼 흑백 1채널로 저장합니다.
- PDF: L1은 HTML에서 바로 만든 텍스트 레이어가 있는 PDF이고, L2와 L3은 실제 스캐너처럼 열화 이미지를 JPEG(품질 85)로 A4에 넣은 스캔형 PDF입니다. PNG는 무손실로 두고 PDF만 JPEG를 써서 용량을 줄입니다.
- 출력: `out/render/{setId}/{문서 유형}-L{단계}.png`와 `.pdf`, 파일별 열화 파라미터를 담은 `out/render/manifest.json`. 파일명에는 세트 ID, 문서 유형, 단계만 쓰고 이름 같은 값은 넣지 않습니다. 커밋하지 않습니다. seed 42 기본 설정(41세트, 문서 161건)은 로컬 기준 약 140초, 약 0.5GB이며 노이즈 때문에 PNG 압축이 잘 되지 않습니다. 빠른 확인은 `--limit`으로 세트 수를 줄입니다.
- 폰트: 시스템 한글 폰트를 씁니다(Windows 맑은 고딕). Linux에서 렌더링하려면 Noto Sans CJK 설치가 필요합니다.
- 테스트: 템플릿 표시값과 열화 파라미터, sharp 후처리는 브라우저 없이 기본 테스트에서 검증합니다. 브라우저가 필요한 렌더 테스트는 별도 스크립트로 분리하고 브라우저가 없으면 건너뛰어, CI는 브라우저 설치 없이 통과합니다.

### 6.4 지표

| 지표 | 정의 | 목표 (가안) |
| --- | --- | --- |
| 필드 추출 정확도 | 정답 라벨 대비 필드 일치율 | 95% 이상 |
| 자동 처리율 | 사람 개입 없이 끝난 비율 | 70% 이상 |
| 재검수 감소율 | 전 건 검수 대비 검수 대상 감소 비율 | 60% 이상 |
| 오류 서류 탐지율 | 누락, 불일치, 중복 서류 중 플래그된 비율 | 90% 이상 |
| 자동 승인 오류율 | 자동 처리 건 중 실제 오류 비율 | 2% 이하 |
| 건당 비용 | 모델 호출 비용 / 처리 건수 | 기준선 측정 후 설정 |
| 평균 처리 시간 | 업로드부터 결과까지 | 기준선 측정 후 설정 |

## 7. 파이프라인 실행

업로드부터 분기까지의 실행 규칙입니다. 7.6의 임시 구현은 표에 적은 주차에 교체하고, 교체한 항목은 완료로 표시합니다.

### 7.1 흐름과 상태 전이

| 순서 | 단계 | 처리 | 성공 시 문서 상태 |
| --- | --- | --- | --- |
| 1 | 업로드 | POST /documents로 파일 1~10개 수신, 파일별 sha256 계산, `originals/` 저장, 트랜잭션으로 claim 1건과 documents N건 생성, 커밋 후 문서별 MASK 잡 등록 | UPLOADED |
| 2 | MASK | 마스킹본을 `masked/` 키에 저장, masked_s3_key 기록 | MASKED |
| 3 | CLASSIFY | 마스킹본으로 문서 유형 판별, documents.type 기록. 재시도까지 스키마 위반이면 review_tasks(사유 CLASSIFY_FAILED)를 만들고 바로 NEEDS_REVIEW | CLASSIFIED (분류 실패 시 NEEDS_REVIEW) |
| 4 | EXTRACT | 분류된 유형의 스키마로 2회 추출, 회차별 extractions 기록, 필드 신뢰도 산출 | EXTRACTED |
| 5 | VALIDATE | claim의 모든 문서가 EXTRACTED 이상이 된 뒤 문서별로 실행, 규칙 결과를 validations에 기록 | VALIDATED |
| 6 | ROUTE | 위반과 신뢰도로 분기, NEEDS_REVIEW면 review_tasks 생성 | AUTO_APPROVED 또는 NEEDS_REVIEW |

- 한 번의 업로드 요청이 claim 하나이며 문서 세트는 업로드 시점에 고정됩니다. 보완 서류 추가(WAITING)는 W6에서 다룹니다.
- 각 단계는 결과를 DB에 기록한 뒤 다음 단계 잡을 등록합니다. EXTRACT를 끝낸 문서와 분류 실패로 NEEDS_REVIEW가 된 문서는 상태를 커밋한 뒤 claim에 EXTRACTED 전 상태(UPLOADED, MASKED, CLASSIFIED) 문서가 남았는지 확인하고, 없으면 유형이 정해진 문서 전체의 VALIDATE 잡을 등록합니다. 커밋 후 확인하므로 마지막에 끝난 문서가 반드시 등록하며, 중복 등록은 잡 ID와 단계 행이 막습니다.
- 분류 실패: 분류 출력이 재시도까지 스키마 위반이어도 단계는 SUCCEEDED로 끝내고 결과에 실패를 남깁니다(`{ ok: false, issues }`). 문서는 유형 없이 NEEDS_REVIEW가 되고 EXTRACT, VALIDATE, ROUTE를 건너뜁니다. 같은 claim의 나머지 문서는 계속 진행하며, 규칙은 유형이 정해진 문서만으로 판정합니다(빠진 유형은 W4의 R-02가 잡음). 실패 결과도 단계 결과이므로 같은 키로 다시 올리면 재사용됩니다.
- 마스킹: 합성 데이터만 쓰는 동안은 원본 바이트를 마스킹본 키로 복사합니다(mode COPY). 실제 마스킹을 구현하기 전에는 실제 개인정보가 담긴 서류를 넣지 않습니다.
- 청구 단위 상태 enum이 없으므로 문서 중 하나라도 NEEDS_REVIEW면 그 세트를 NEEDS_REVIEW로 집계합니다.
- 한계: 스키마 위반이 아닌 오류(API 장애, 월 비용 상한 차단, 픽스처에 없는 파일 등)로 문서가 EXTRACTED 전에 최종 실패(큐 재시도 소진 또는 재시도 불가 오류)하면 그 claim은 VALIDATE로 넘어가지 않습니다. 이런 실패 문서의 검수 큐 이관은 W6에서 다룹니다.

### 7.2 단계 실행과 멱등성

단계 행은 내용 단계(MASK, CLASSIFY, EXTRACT)는 `(content_hash, step)`으로, 문서 단계(VALIDATE, ROUTE)는 `(document_id, step)`으로 찾습니다. 재시도와 재처리는 새 행을 넣지 않고 같은 행을 갱신합니다.

| 단계 | content_hash |
| --- | --- |
| MASK | file_hash |
| CLASSIFY, EXTRACT | sha256(`{file_hash}:{model}:{prompt_version}`)의 16진 문자열. prompt_version은 단계별 프롬프트 버전(분류는 classify, 추출은 extract 버전) |
| VALIDATE, ROUTE | 비움 |

- 모델이나 프롬프트 버전이 바뀌면 키가 바뀌므로 이전 결과를 재사용하지 않고 다시 호출합니다. 모의 제공자 결과가 실모델 결과로 재사용되지 않는 것도 이 때문입니다.
- 이미지 축소 기준, effort, max_tokens처럼 출력에 영향을 주는 요청 설정을 바꾸면 해당 프롬프트 버전을 올립니다. 키는 모델과 프롬프트 버전만 보기 때문입니다.
- 감사 로그의 input_hash는 키가 아니라 계속 file_hash를 남깁니다.

| 기존 행 | 동작 |
| --- | --- |
| 없음 | insert (RUNNING, attempts 1, started_at 현재 시각) |
| SUCCEEDED | 실행하지 않고 저장된 result 재사용, 감사 로그 `STEP_REUSED` |
| FAILED, 또는 started_at이 5분 이상 지난 RUNNING | 같은 행 update (RUNNING, attempts + 1, started_at 갱신, error와 finished_at 비움) |
| 5분 이내의 RUNNING | 실행하지 않음 (다른 워커가 처리 중) |

- 실행이 끝나면 SUCCEEDED, result, finished_at을 쓰고, 실패하면 FAILED, error, finished_at을 쓴 뒤 예외를 다시 던져 큐 재시도에 맡깁니다.
- insert가 유니크 제약에 걸리면(동시 실행) 행을 다시 읽어 위 표대로 판단합니다.
- 같은 파일을 다른 문서로 다시 올리면 내용 단계는 원 문서의 행을 재사용하므로 모델을 다시 부르지 않고 새 행도 생기지 않습니다. 회차별 extractions 행도 원 문서에만 있고, 새 문서는 단계 result의 추출값을 씁니다. 문서 단계는 새 문서마다 실행합니다.
- 이미 끝난 문서의 잡을 다시 등록하면 모든 단계가 `STEP_REUSED`로 지나가고 attempts는 바뀌지 않습니다.
- 감사 로그: 단계 전이마다 actor `system`으로 `STEP_STARTED`, `STEP_SUCCEEDED`, `STEP_FAILED`, `STEP_REUSED`, `STATUS_CHANGED`를 기록합니다. 모델 단계는 model과 prompt_version을, 모든 단계는 input_hash에 file_hash를 남깁니다.

### 7.3 모의 LLM 제공자

`MOCK_LLM=true`일 때 쓰는 제공자로, 실모델과 같은 인터페이스(분류, 추출)를 가집니다. 이미지를 읽지 않고 파일 해시로 정답 라벨을 찾는 픽스처 인덱스(`MOCK_FIXTURES_PATH`)를 씁니다. 인덱스에 없는 파일은 분류 단계에서 실패합니다(스키마 위반이 아닌 오류라 7.1 분류 실패 분기가 아니라 큐 재시도 대상). model은 `mock`, prompt_version은 분류와 추출 모두 `mock-v1`입니다.

- 기본 동작: 분류는 정답 문서 유형, 추출은 정답 라벨을 그대로 돌려줍니다.
- 출력 검증: 모든 출력은 @proofgate/schema Zod 스키마로 검증합니다. 형식 위반이면 오류 내용을 붙여 1회 재시도하고, 재시도도 실패하면 그 회차는 스키마 위반(SCHEMA_INVALID)으로 기록하고 모든 필드를 `null`로 봅니다.
- 2회 추출: 같은 입력으로 회차 1, 2를 호출해 비교합니다.

오류 주입은 문서별로 시드, 파일 해시, 오류 종류(필요하면 회차와 시도)로 파생한 난수로 정하므로 같은 시드면 같은 결과가 나옵니다. 종류별 비율은 환경변수로 받고 기본값은 0입니다.

| 종류 | 환경변수 | 동작 |
| --- | --- | --- |
| 값 변경 | MOCK_ERROR_RATE_VALUE_CHANGE | 필드 하나를 두 회차 모두 같은 오답으로 바꿈 (금액 10~30% 증감, 텍스트 1자 교체, 날짜 1~5일 이동). 체계적 오독이라 회차 비교로 잡히지 않음 |
| null | MOCK_ERROR_RATE_NULL_FIELD | 필드 하나를 두 회차 모두 null로 둠 |
| 형식 위반 | MOCK_ERROR_RATE_FORMAT | 시도마다 독립으로 금액 필드를 `"48,000원"` 같은 문자열로 출력해 Zod 실패 유발 |
| 회차 불일치 | MOCK_ERROR_RATE_RUN_MISMATCH | 회차 2에서만 필드 하나를 바꿈 |
| 오분류 | MOCK_ERROR_RATE_MISCLASSIFY | 분류가 다른 유형을 돌려줌. 그 유형으로 추출하면 모든 필드를 null로 돌려줌 |

### 7.4 Claude 제공자

`MOCK_LLM=false`일 때만 쓰는 제공자로, 모의 제공자와 같은 인터페이스(분류, 추출)를 Anthropic SDK로 구현합니다. `MOCK_LLM=false`면 `ANTHROPIC_API_KEY`가 필수입니다.

| 항목 | 규칙 |
| --- | --- |
| 모델 | 소형은 `LLM_MODEL_SMALL`, 대형은 `LLM_MODEL_LARGE`. 값이 없으면 설정 파일(`apps/api/config/llm.json`)의 기본값. 분류와 추출은 소형 모델만 쓰고, 대형 모델은 호출 경로만 두고 이번 주차에는 쓰지 않음 |
| 단가 | 설정 파일에 모델별 입력, 출력 단가(USD / 100만 토큰)와 장문맥 구간, 확인 출처와 날짜를 둠. 선택한 모델의 단가가 없으면 기동 실패 |
| 입력 | 마스킹본을 PNG로 변환하고 긴 변을 `LLM_IMAGE_MAX_EDGE`(기본 1500px) 이하로 비율 유지 축소, 작은 이미지는 키우지 않음. PDF는 이번 주차에 다루지 않으며 분류 실패로 처리 |
| 출력 | 구조화 출력(`output_config.format` json_schema). 스키마는 @proofgate/schema Zod에서 만들되, JSON 스키마로 옮겨지지 않는 제약(마스킹 계좌번호 `*` 포함, 앞뒤 공백 제거 등)이 있으므로 받은 뒤 반드시 Zod로 다시 검증 |
| 프롬프트 | `apps/api/src/llm/prompts`에 단계별 파일로 두고 버전 문자열(`classify-v1`, `extract-v1`)을 붙임. 읽을 수 없거나 서류에 없는 값은 추측하지 말고 null로 답하라는 지침 포함 |
| 형식 위반 | 7.3과 같은 규칙으로 Zod 오류 요약을 붙여 1회 재시도. refusal, max_tokens 중단, JSON 파싱 실패도 형식 위반으로 봄 |
| API 오류 | 429, 5xx, 연결 오류만 지수 백오프 재시도(1초 시작, 2배씩, 최대 30초, retry-after 헤더가 있으면 그 값 우선). 횟수는 `LLM_API_MAX_RETRIES`(기본 3). 그 밖의 4xx는 재시도하지 않음. SDK 내부 재시도는 꺼서 시도마다 llm_calls에 남김 |
| 호출 기록 | 시도마다 llm_calls 1행(5절) |
| 월 비용 상한 | `LLM_MONTHLY_BUDGET_USD`(기본 5). 호출 전에 이번 달 누적 비용과 이번 호출의 최대 추정 비용(이미지 시각 토큰과 프롬프트 토큰의 입력 비용, max_tokens 전부의 출력 비용) 합이 상한을 넘으면 호출하지 않고 `BudgetExceededError`를 냄. 파이프라인은 재시도 불가 오류로 단계를 실패시킴 |
| 평가 1회 상한 | 평가 스크립트는 `EVAL_RUN_BUDGET_USD`(기본 0.3)를 따로 둠. 실행 전 최대 추정 비용을 보여 주고 상한이나 월 잔액을 넘으면 실행하지 않으며, 실행 중 누적 실비가 상한에 닿으면 멈춤 |

- 모델 ID와 단가는 코드에 쓰지 않습니다. 모델을 바꾸면 키가 바뀌어(7.2) 다시 호출합니다.
- 동시 실행 워커가 같은 시점에 상한을 확인하므로 상한은 최대 (워커 동시성 x 호출 1건 최대 추정 비용)만큼 넘을 수 있습니다.

### 7.5 검증, 신뢰도, 분기

- 검증: 규칙 엔진이 claim 단위로 R-01~R-07을 판정하고(4.1), 문서마다 그 문서가 기록 대상인 규칙 결과만 validations에 기록합니다. 판정 불가는 passed=true, detail.applicable=false입니다. 규칙에 쓰는 값은 1회차 추출값이고, 1회차가 스키마 위반이면 2회차 값입니다. 문서의 위반 목록은 그 문서에 기록된 규칙 중 applicable이고 passed=false인 규칙 ID입니다.
- 필드 신뢰도: 두 회차 값이 같고 null이 아니면 1.0, 값이 다르면 0.5, 어느 회차든 null이면 0입니다. 배열 필드(items)는 전체를 깊게 비교합니다.
- 문서 신뢰도: 핵심 필드 신뢰도의 최솟값입니다. 핵심 필드는 문서 유형별 전 필드입니다.
- 임계값: settings의 `confidence_threshold`를 읽고, 없으면 환경변수 `CONFIDENCE_THRESHOLD_DEFAULT`(기본 0.8)를 씁니다.
- 분기: 아래 순서로 판정하고 해당하는 사유 코드를 모두 붙입니다.

| 조건 | 사유 코드 | 결과 |
| --- | --- | --- |
| 분류가 재시도까지 스키마 위반 (CLASSIFY 단계에서 바로 분기) | CLASSIFY_FAILED | NEEDS_REVIEW |
| 규칙 위반 있음 | 규칙 ID (예: R-01) | NEEDS_REVIEW |
| 추출 회차가 스키마 위반 | SCHEMA_INVALID | NEEDS_REVIEW |
| null 필드 있음 | NULL_FIELD | NEEDS_REVIEW |
| 문서 신뢰도 < 임계값 | LOW_CONFIDENCE | NEEDS_REVIEW |
| 해당 없음 | 없음 | AUTO_APPROVED |

### 7.6 임시 구현과 교체 주차

| 대상 | 현재 구현 | 교체 내용 | 주차 | 위치 |
| --- | --- | --- | --- | --- |
| 마스킹 | 원본 복사 | 민감 필드 마스킹 | 실제 개인정보 서류 투입 전 | apps/api/src/pipeline/pipeline.service.ts |
| 불일치 필드 판정 | 없음 (대형 모델 호출 경로만 있음) | 두 회차가 어긋난 필드를 대형 모델이 판정 | W5 | apps/api/src/llm |
| 입력 형식 | PNG만 (PDF는 분류 실패) | PDF 입력 | 미정 | apps/api/src/llm |
| 규칙 | 완료: R-01~R-07 규칙 엔진, claim 단위 판정 (4.1) | 기한과 한도를 settings 관리자 설정으로 | W4 완료, 설정 화면은 W6 | apps/api/src/rules |
| 필드 신뢰도 | 회차 일치와 null만 사용 | 규칙 통과 여부, 모델 자기평가 조합 | W5 | apps/api/src/confidence |
| 핵심 필드 | 유형별 전 필드 | 평가 결과로 선정 | W5 | apps/api/src/confidence |
| 분기 | 7.5 표, 자동 승인 한도는 R-05 위반으로 반영(완료) | 튜닝된 임계값 | W5 | apps/api/src/routing |
| 검수 우선순위 | 0 고정 | 심각도, 금액, 대기 시간 가중 합산 | W6 | apps/api/src/pipeline/pipeline.service.ts |

### 7.7 통합 확인

`pnpm --filter api flow:check`가 렌더한 PNG를 POST /documents로 올려 분기까지 완주시키고 세트별 최종 상태를 기대 분기와 비교합니다. 로컬 인프라가 필요하므로 `pnpm run check`와 CI에는 넣지 않습니다. 시나리오마다 파이프라인 테이블과 큐를 비우는데, 모의 제공자는 오류 주입 설정이 바뀌어도 model과 prompt_version이 같아 내용 단계 결과가 재사용되기 때문입니다.

- 기대 분기: 라벨 기대 분기와 비교합니다. 주입 시나리오는 검출이 보장되는 오류(null, 형식 위반, 회차 불일치, 오분류)가 있으면 NEEDS_REVIEW를 기대합니다. 주입 없음에서는 위반 세트마다 기대 규칙 ID가 검수 사유에 들어 있는지도 확인합니다.
- R-03 순서: R-03 세트의 원 세트(duplicateOf)가 선택에 없으면 보조 세트로 함께 올리고 비교표에서는 뺍니다. SAME_FIELDS는 앞선 claim이 추출된 뒤에만 비교되므로(4.1) R-03 외 세트를 먼저 분기까지 끝낸 뒤 R-03 세트를 올립니다.
- 중복 확인: 같은 세트를 다시 올려 새 claim과 documents가 생기고, 내용 단계 행이 늘지 않으며, 새 문서의 내용 단계 실행이 0건(모델 호출 없음)인지 확인합니다. 같은 파일 재업로드는 R-03 SAME_FILE이므로 재업로드 claim은 NEEDS_REVIEW이고 문서마다 R-03 사유와 SAME_FILE code가 붙어야 합니다. 끝난 문서의 MASK 잡을 다시 등록하면 5개 단계가 모두 재사용되고 attempts와 상태가 그대로인지 확인합니다.

seed 42, L2 PNG, 시나리오별 2세트(16세트, 문서 62건)와 R-03 원 세트 보조 2세트(set-0004, set-0018, 문서 8건), 주입 비율 종류별 0.15의 결과입니다. 비교표는 16세트 기준이며 주입은 시드와 파일 해시로 정해지므로 W3 결과와 같은 문서에 같은 오류가 들어갑니다.

| 확인 | W3 (R-01만) | W4 (규칙 엔진) |
| --- | --- | --- |
| 주입 없음 | R-01 세트 2건만 NEEDS_REVIEW, R-02~R-07 세트 12건은 AUTO_APPROVED | 16세트 모두 라벨 기대 분기와 일치, 위반 세트 14건 모두 기대 규칙 ID가 사유에 포함 |
| 중복 재업로드 | 내용 단계 실행 0건, 최종 상태 동일(AUTO_APPROVED) | 내용 단계 행 12건 그대로, 실행 0건, STEP_REUSED 12건, NEEDS_REVIEW와 문서 4건 모두 R-03 SAME_FILE |
| 끝난 문서 재등록 | 5개 단계 재사용 | 5개 단계 재사용, 새 실행 0건, attempts와 상태 그대로 |

| 주입 종류 | 주입 문서 | W3 NEEDS_REVIEW | W4 NEEDS_REVIEW | W4 통과 |
| --- | --- | --- | --- | --- |
| 값 변경 | 9 | 1 | 9 | 0 |
| null | 6 | 6 | 6 | 0 |
| 형식 위반 (재시도까지 실패) | 1 | 1 | 1 | 0 |
| 회차 불일치 | 10 | 10 | 10 | 0 |
| 오분류 | 7 | 7 | 7 | 0 |

- 값 변경 자동 승인은 9건 중 8건에서 0건으로 줄었습니다. 다만 실패한 규칙의 근거(validations.detail.evidence)를 보면 규칙이 바뀐 필드 자체를 잡은 경우는 없습니다. 6건은 같은 claim의 다른 문서가 오분류되어 R-02가 claim 전 문서에 붙은 경우이고(R-02는 claim의 모든 문서에 기록), 3건은 그 세트가 원래 위반 세트(R-03, R-04, R-06)라서입니다. 이 표본에서는 값 변경이 모두 다른 이유로 검수 대상인 claim에 들어갔을 뿐이므로, 체계적 오독 단독의 검출력은 W5 평가셋에서 정상 세트 기준으로 따로 측정합니다. 통장 사본의 예금주와 계좌번호처럼 어떤 규칙도 보지 않는 필드의 오독은 규칙으로 잡을 수 없습니다.
- 오분류 7건이 든 claim은 모두 R-02(MISSING_DOCUMENT 또는 TYPE_CONFLICT) 사유를 받았습니다. W3에서 오분류 시 R-01 사유만 빠지던 한계를 R-02가 claim 단위로 대신 잡습니다.
- 발견한 한계: 주입 있음에서 set-0027(R-03)은 R-03 사유 없이 NULL_FIELD로만 검수 큐에 갔습니다. 원 세트 set-0018에 청구서 청구 금액 null 주입과 영수증 오분류가 들어가 원 claim의 핵심 키를 만들 수 없었기 때문입니다(set-0027 쪽 키는 정상). SAME_FIELDS는 두 claim 모두 키 필드를 읽어야 성립하므로, 앞선 claim의 추출이 불완전하면 다른 파일로 다시 낸 중복 청구를 놓칠 수 있습니다. 원 claim도 검수 대상이었으므로 검수 단계(W6)에서 같은 청구인의 최근 claim을 함께 보여 주는 방식으로 보완합니다.

### 7.8 실모델 소규모 평가

`pnpm --filter api eval:real`은 렌더한 PNG를 파이프라인을 거치지 않고 Claude 제공자로 직접 분류하고 2회 추출해 정답 라벨과 비교합니다. `ANTHROPIC_API_KEY`가 없으면 실행하지 않고 설정 방법만 출력하며, 실제 비용이 들므로 `pnpm run check`와 CI에는 넣지 않습니다. 호출은 llm_calls에 document_id 없이 기록되어 월 상한에도 합산되고, 평가 1회 상한(`EVAL_RUN_BUDGET_USD`)을 따로 확인합니다. 실행 전에 문서별 최대 호출 수(분류 2시도, 추출 2회차 x 2시도)와 최대 추정 비용을 표로 보여 주고, 합계가 평가 1회 상한과 월 잔액 중 작은 값을 넘으면 실행하지 않습니다. 요약 JSON은 `packages/eval/out/eval-real/`에 남깁니다(커밋하지 않음).

- 필드 정확도: 분류가 맞은 문서의 1회차 추출값(1회차가 스키마 위반이면 2회차)을 라벨과 비교합니다. 문자열은 앞뒤 공백을 무시하고 items는 깊게 비교합니다. 분류가 틀리면 그 문서의 필드는 모두 틀린 것으로 셉니다.
- 키 노출 확인: 출력에는 키 설정 여부만 찍습니다. 실제 키 실행 출력, 가짜 키(401) 실행 출력, 요약 JSON에서 `sk-ant` 문자열이 0건인 것을 확인했습니다.

2026-12-09, seed 42 `set-0001`(NORMAL) 4유형 x L1, L2 = 8건, `claude-haiku-5-5`, `classify-v1`, `extract-v1`, effort low, 이미지 긴 변 1500px의 결과입니다.

| 지표 | 결과 |
| --- | --- |
| 분류 정확도 | 100% (8/8) |
| 필드 정확도 | 100% (28/28) |
| 두 회차 완전 일치 문서 | 100% (8/8) |
| null 필드 | 0건 |
| 호출 수 | 24 (분류 8, 추출 16), 형식 위반 재시도와 API 오류 재시도 0 |
| 토큰 | 입력 76,200 (분류 21,848, 추출 54,352), 출력 1,314 |
| 비용 | 실비 $0.008278 (문서당 약 $0.0010), 실행 전 최대 추정 $0.097312 |
| 지연 시간 | 호출 평균 1.9초, 최대 3.9초. 문서당(분류 1회와 추출 2회 순차) 평균 6.3초, 최대 8.4초 |

| 문서 유형 | 분류 | 필드 |
| --- | --- | --- |
| CLAIM_FORM | 2/2 | 8/8 |
| ITEMIZED_BILL | 2/2 | 8/8 |
| RECEIPT | 2/2 | 8/8 |
| BANK_COPY | 2/2 | 4/4 |

- 한 세트, 깨끗하거나 가벼운 열화(L1, L2)뿐인 8건이라 정확도 수치는 연동 확인용이며 일반화하지 않습니다. L3와 위반 세트를 포함한 정확도와 임계값은 W4, W5 평가셋으로 측정합니다.
- 입력 토큰은 호출당 약 2,700에서 3,400이며 대부분 이미지(1061x1500, 약 2,050 시각 토큰)와 구조화 출력 스키마입니다. 최대 추정이 실비의 약 12배인 것은 출력을 max_tokens 전부로, 모든 시도를 재시도로 가정하기 때문입니다.
- 이 단가면 평가셋 전체(161건 x 3단계 = 483건)도 약 $0.5이므로 월 상한 기본값 5달러를 유지합니다.

### 7.9 실모델 파이프라인 한 흐름

`pnpm --filter api flow:real`은 `MOCK_LLM=false`로 API와 워커를 띄워 렌더한 PNG를 POST /documents로 올리고 분기까지 완주시킵니다. 7.8과 달리 큐, 단계 실행기, 캐시 키, llm_calls 기록, 월 상한 차단을 모두 거칩니다. `ANTHROPIC_API_KEY`가 없으면 설정 방법만 출력하고 끝나며, `pnpm run check`와 CI에는 넣지 않습니다.

- 대상: `--sets 세트ID:단계` 목록(기본 `set-0001:1,set-0021:2`). 실행 시점 규칙으로 라벨 기대 분기를 낼 수 있는 NORMAL과 R-01 세트를 기본으로 씁니다.
- 비용: 실행 전 문서별 최대 추정 비용(7.8과 같은 식)과 허용 한도 = min(`EVAL_RUN_BUDGET_USD`, 월 상한 - 이번 달 누적)을 보여 주고, 넘으면 실행하지 않습니다. 자식 워커의 `LLM_MONTHLY_BUDGET_USD`를 이번 달 누적 + 허용 한도로 낮춰 기존 호출 전 차단이 이번 실행 한도를 지키게 합니다.
- 초기화: 로컬 DB에서만 실행하고 파이프라인 테이블과 큐를 비웁니다. llm_calls는 지우지 않으므로 다시 실행하면 비용이 다시 듭니다.
- 확인: 세트별 최종 상태와 라벨 기대 분기, 문서별 llm_calls 기록, 첫 세트를 새 claim으로 다시 올렸을 때 새 llm_calls 0건과 내용 단계 실행 0건, 실행 비용 합계.

2026-12-10, `claude-haiku-5-5`, `classify-v1`, `extract-v1`, 월 상한 2달러 결과입니다.

| 확인 | 결과 |
| --- | --- |
| 대상 | set-0001(NORMAL) L1, set-0021(R-01) L2, claim 2개, 문서 8건 |
| 실행 전 최대 추정 | $0.097312 (허용 한도 $0.3) |
| 최종 상태 | set-0001 AUTO_APPROVED, set-0021 NEEDS_REVIEW(사유 R-01), 둘 다 라벨 기대 분기와 일치 |
| 분류 | 8건 모두 정답 유형 |
| llm_calls | 24건(문서마다 분류 1, 추출 2), 전부 success, 형식 위반과 API 오류 재시도 0 |
| 토큰 | 입력 76,200, 출력 1,214 |
| 비용 | 실비 $0.008226 (문서당 약 $0.0010) |
| 처리 시간 | 업로드부터 8건 분기까지 12.3초 (워커 동시 처리) |
| 재업로드 | set-0001을 새 claim으로 다시 올려 새 llm_calls 0건, 내용 단계 실행 0건, 최종 상태 AUTO_APPROVED |
| 키 노출 | 실행 출력에 `sk-ant` 0건 |

- 실행 시점의 VALIDATE는 R-01만 판정했습니다. 재업로드가 AUTO_APPROVED인 것도 이 때문이며, R-03 구현 뒤에는 같은 파일 재업로드가 R-03(SAME_FILE)으로 검수 큐에 갑니다(4.1).
- 실행 당시 Windows가 8333 포트를 예약 범위로 잡아 SeaweedFS를 호스트 포트 18333으로 띄우고 `S3_ENDPOINT`만 바꿔 실행했습니다. 이후 저장소 기본값을 바꿔 docker compose는 `S3_HOST_PORT`(기본 18333)로 호스트 포트를 열고 `.env.example`의 `S3_ENDPOINT`도 18333을 가리킵니다.

## 8. 화면

시안: https://claude.ai/artifact/DzbBHH3coz51VudoF5MpbG

서류 업로드, 처리 현황, 검수 큐, 검수 상세, 대시보드, 평가 리포트, 감사 로그, 설정
