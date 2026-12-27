# CLAUDE.md

ProofGate 저장소의 작업 규칙입니다. 코드를 작성하거나 수정하기 전에 이 문서와 docs 폴더를 먼저 확인합니다.

## 프로젝트 개요

보험 청구 서류를 구조화하고 규칙으로 검증해 자동 승인과 사람 검수로 분기하는 에이전트 파이프라인입니다. AX 개발 직무 지원용 포트폴리오이며 문제 정의, 프로토타입, 배포와 운영, 효과 측정까지 전 사이클을 증명하는 것이 목적입니다. 상세는 docs/SPEC.md와 docs/ARCHITECTURE.md를 따릅니다.

## 구조

```
apps/web        Next.js 검수 화면과 대시보드
apps/api        NestJS (src/main.ts HTTP, src/worker.ts 큐 워커, src/erp-mcp.ts 모의 ERP MCP 서버)
packages/schema Zod 스키마와 공용 타입
packages/eval   평가셋 생성기와 평가 스크립트
infra           docker compose, 배포 스크립트, CI 보조 파일
docs            설계 문서
```

## 명령어

```bash
pnpm install              # 의존성 설치
docker compose up -d      # Postgres, Redis, SeaweedFS(S3 호스트 포트 S3_HOST_PORT, 기본 18333), 모의 ERP(ERP_MCP_PORT, 기본 3200) 기동과 버킷 생성
pnpm --filter api dev     # API 개발 서버
pnpm --filter web dev     # 웹 개발 서버
pnpm --filter eval generate -- --seed 42  # 합성 청구 세트 정답 라벨 생성 (packages/eval/out)
pnpm --filter eval render -- --seed 42    # 서류 PNG와 PDF 열화 3단계 증분 렌더 (out/render, 새 세트와 라벨이 바뀐 세트만, --clean은 전체, --limit으로 세트 수 제한)
pnpm --filter eval split -- --seed 42     # 개발용, 홀드아웃 분할 매니페스트 생성 (packages/eval/datasets/{버전}.json, 커밋 대상, 같은 버전 덮어쓰기 금지, --check는 확인만)
pnpm --filter eval sample -- --seed 42    # 실모델 기준선용 개발용 층화 표본 매니페스트 (packages/eval/datasets/samples, 커밋 대상, 우선순위 순서, 덮어쓰기 금지)
pnpm --filter eval recompute -- <리포트.json> --docs <이름>  # 저장된 .cases.json을 현재 지표 정의로 재집계 (파이프라인 재실행 없음, --docs는 docs/eval/{이름}.md)
pnpm --filter eval test:render            # Playwright Chromium이 필요한 렌더 테스트 (CI 제외, 브라우저 없으면 건너뜀)
pnpm run check            # CI와 같은 순서로 generate, validate, typecheck, lint, test
pnpm --filter api db:migrate  # Prisma 마이그레이션 생성과 적용
pnpm --filter api seed:dev    # 개발용 역할별 계정 생성 (로컬 DB 전용, .env의 SEED_*_PASSWORD 필요)
pnpm --filter api review:check  # 실제 Postgres에서 로그인, 검수 결정, 재판정, 재제출, 위반 확인 처리, 동시 처리 확인 (seed:dev 필요, 확인용 claim만 만들고 지움, check 제외)
pnpm --filter api dev:erp     # 모의 ERP MCP 서버를 호스트에서 실행 (docker compose의 erp-mcp 대신 쓸 때)
pnpm --filter api post:check  # 실제 Postgres에서 업로드, 자동 승인과 검수 승인, ERP 전기, 장애와 중복 확인 (별도 DB proofgate_check와 Redis 1번 DB를 새로 만들어 사용, 로컬 인프라와 렌더 결과 필요, check 제외)
pnpm --filter api erp:retry -- --claim <청구 ID>  # ERP 전기가 최종 실패한 청구를 다시 등록, 생략하면 실패한 청구 전체
pnpm --filter api db:check    # DB 연결과 멱등 제약 확인
pnpm --filter api s3:check    # S3 버킷 접근과 업로드, 다운로드 왕복 확인
pnpm --filter api flow:check -- --per-scenario 2 --level 2  # 렌더 PNG 업로드부터 분기까지 모의 응답 통합 확인, 오류 주입 없음과 있음, 중복 재사용, 개발용 세트만 (로컬 인프라와 렌더 결과 필요, check 제외, 파이프라인 테이블을 비움)
pnpm --filter api eval:run -- --stress --docs  # SPEC 6.5 지표 평가 리포트, 기본은 개발용 분할(--split holdout은 최종 리포트 전용)과 모의 응답 주입 없음과 있음(종류별 0.03), --stress는 0.15 실행 추가, 분할 전 세트 L1~L3 (로컬 인프라와 렌더 결과 필요, check 제외, 파이프라인 테이블을 비움, --docs로 docs/eval에 요약 저장)
pnpm --filter api eval:run -- --mode real --levels 1 --limit 2  # 실모델 평가 (ANTHROPIC_API_KEY 필요, 예상 비용이 한도 안일 때만 실행, --dry-run은 추정만, check와 CI 제외)
pnpm --filter api eval:run -- --mode real --levels 1,2,3 --sample packages/eval/datasets/samples/<표본>.json --fit-budget --dry-run  # 실모델 표본 평가, --fit-budget은 예상 최대가 한도를 넘으면 우선순위 앞부분만 실행 (실행 한도는 EVAL_RUN_BUDGET_USD)
pnpm --filter api eval:run -- --skip-none --judge on --docs  # 회차 불일치 필드 판정 신호를 켠 모의 평가 (모의 판정 오답 비율 --judge-error-rate는 가정값, 기본은 판정 끔)
pnpm --filter api eval:run -- <중단된 실행과 같은 옵션> --resume <중단된 리포트.json>  # 끝난 claim과 저장된 모델 단계 결과를 재사용해 이어 실행 (모의 재현은 --skip-none --abort-after <claim 수>로 중단)
pnpm --filter api judge:real -- --report <실모델 리포트.json> --dry-run  # 실모델 리포트의 회차 불일치 필드만 대형 모델로 재판정 (ANTHROPIC_API_KEY 필요, 실행 전 추정 표시, --limit 기본 0.5달러로 실제 누적 비용 기준 중단, 개발용만, check와 CI 제외)
pnpm --filter api quality:measure -- --docs  # 개발용 렌더 PNG 품질 지표 분포와 단계별 등급 분포 (홀드아웃 제외, --from으로 저장 지표 재사용, check 제외)
pnpm --filter api curve -- --docs  # 저장된 실모델 결과와 판정으로 신뢰도 임계값 곡선 재계산, 모의는 주입 재연 (모델 API와 DB 호출 없음, 네트워크 차단, 개발용만, --skip-mock은 실모델만, --docs는 docs/eval/curve-*.{json,md,png})
pnpm --filter api report:replay  # 평가 리포트 v1의 구성별 수치를 저장된 결과로 재집계해 docs/eval/report-v1-replay.json 생성 (모델 API와 DB 호출 없음, 네트워크 차단, 개발용만, 품질 측정값과 렌더 결과 필요, --out으로 다른 경로)
pnpm --filter api eval:real   # 실모델 소규모 수동 평가 (ANTHROPIC_API_KEY와 로컬 Postgres, 렌더 결과 필요, 실행 전 예상 비용 표시, check와 CI 제외)
pnpm --filter api flow:real   # 실모델 워커로 업로드부터 분기까지 확인 (ANTHROPIC_API_KEY와 로컬 인프라, 렌더 결과 필요, 실행 전 예상 비용 표시, 파이프라인 테이블을 비움, check와 CI 제외)
```

## 코딩 규칙

- TypeScript strict 모드를 사용하고 any는 쓰지 않습니다.
- 모델 출력은 반드시 Zod 스키마로 검증한 뒤 사용합니다.
- 코드 주석은 기능 설명만 간결체로 작성합니다. 진행 메모나 작업 이력은 주석에 넣지 않습니다.
- 각 파이프라인 단계는 멱등 키(문서 해시와 단계명, 모델 단계는 모델과 프롬프트 버전 포함)로 재실행해도 결과가 같게 만듭니다.
- 모든 추출, 판단, 승인은 모델과 프롬프트 버전, 입력 해시, 결과를 감사 로그에 기록합니다.

## 비용과 보안 규칙

- 개발 중 기본값은 모의 응답입니다. 환경변수 `MOCK_LLM=true`가 기본이며 실모델 연동은 명시적으로 켭니다.
- 실모델 평가는 CI에서 자동 실행하지 않고 수동으로만 실행합니다.
- 같은 입력은 캐시해 재호출하지 않습니다. 월 사용 상한과 요청당 비용 로그를 둡니다(`LLM_MONTHLY_BUDGET_USD`, llm_calls).
- 모델 ID와 단가는 코드에 쓰지 않고 환경변수와 `apps/api/config/llm.json`으로 관리합니다.
- 실제 개인정보와 실제 의료기록을 쓰지 않습니다. 외부 모델에는 합성 또는 공개 데이터만 보냅니다.
- 실제 마스킹을 구현하기 전에는 실제 개인정보가 담긴 서류를 넣지 않습니다.
- API 키와 시크릿은 커밋하지 않습니다. `.env`는 gitignore에 두고 `.env.example`만 관리합니다.

## 커밋 컨벤션

형식은 `타입 : 내용` 입니다.

| 타입 | 용도 |
| --- | --- |
| Feat | 기능 추가 |
| Fix | 버그 수정 |
| Docs | 문서 |
| Refactor | 구조 개선 |
| Test | 테스트와 평가 |
| Chore | 설정과 의존성 |
| CI | 파이프라인 |

예시: `Feat : 합계 일치 검증 규칙 추가`

## 진행 방식

- 코드는 파일로 한 번에 만들지 않고 대화 안에서 코드 블록으로 하나씩 설명하며 함께 작성합니다.
- 하루 마무리는 세 가지로 정리합니다. 오늘 내용의 이론 설명과 작성 코드 분석, 내일 진행 내용 간단 설명, 커밋 메시지 추천입니다.
- 한 번에 하나의 단계만 진행하고 단계가 끝나면 로드맵 체크박스를 갱신합니다.

## 문서 작성 규칙

- 문서와 지원서용 글에서는 가운뎃점을 쓰지 않고 쉼표나 "및"으로 대체합니다.
- 설계가 바뀌면 코드보다 먼저 docs의 해당 문서를 수정합니다.
