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

## 5. 데이터 모델

| 테이블 | 주요 컬럼 |
| --- | --- |
| users | id, name, role |
| claims | id, status, created_at |
| documents | id, claim_id(FK), type, status, file_hash, s3_key, masked_s3_key, created_at, updated_at |
| pipeline_steps | id, document_id(FK), step, content_hash, status, result(json), error, attempts, created_at, updated_at |
| extractions | id, document_id, run_no, fields(json), field_confidence(json), model, prompt_version, created_at |
| validations | id, document_id, rule_id, passed, detail, created_at |
| review_tasks | id, document_id, priority, reasons(json), status, assigned_to, created_at, updated_at |
| decisions | id, document_id, decided_by, action, note, created_at |
| audit_logs | id, actor, action, document_id, model, prompt_version, input_hash, result(json), created_at |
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

content_hash는 내용 단계에만 문서의 file_hash를 넣고 문서 단계에는 비워 둡니다. Postgres 유니크 제약은 NULL끼리 충돌하지 않으므로 부분 인덱스 없이 두 멱등 규칙이 함께 성립합니다.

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

## 7. 화면

시안: https://claude.ai/artifact/DzbBHH3coz51VudoF5MpbG

서류 업로드, 처리 현황, 검수 큐, 검수 상세, 대시보드, 평가 리포트, 감사 로그, 설정
