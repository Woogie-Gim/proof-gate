import { DOCUMENT_TYPES, type DocumentType } from '@proofgate/schema';
import { compareFields, sameValue } from './field-compare.js';
import { type Ratio, ratio, ratioOf } from './ratio.js';
import { markdownTable } from './report.js';
import type { EvalCase, EvalDocument } from './types.js';

// 실모델 기준선 분석 (SPEC 6.6 실모델 분석 부록, 6.7), 순수 함수
// 회차 일치는 두 회차가 모두 스키마를 통과하고 그 필드 값이 둘 다 null이 아닌 경우만 비교
// 신뢰도 1.0(7.5)을 받는 조건과 같으므로 "일치했지만 틀림"이 체계적 오독

export const ERROR_PATTERNS = [
  'MISCLASSIFIED',
  'FORMAT',
  'NULL',
  'DIGIT_COUNT',
  'DIGIT_SUBSTITUTION',
  'DATE_MISREAD',
  'CHAR_CONFUSION',
  'SPACING',
  'TRUNCATION',
  'MASK_PATTERN',
  'ITEMS_ROWS',
  'ITEMS_AMOUNT',
  'ITEMS_NAME',
  'OTHER',
] as const;
export type ErrorPattern = (typeof ERROR_PATTERNS)[number];

export const ERROR_PATTERN_LABELS: Record<ErrorPattern, string> = {
  MISCLASSIFIED: '오분류로 값 없음',
  FORMAT: '형식 문제 (회차 스키마 위반, 타입 다름)',
  NULL: '읽지 못함 (null)',
  DIGIT_COUNT: '숫자 자릿수 오독',
  DIGIT_SUBSTITUTION: '같은 자릿수 숫자 교체',
  DATE_MISREAD: '날짜 오독',
  CHAR_CONFUSION: '비슷한 글자 혼동 (같은 길이)',
  SPACING: '공백 차이',
  TRUNCATION: '잘림 또는 일부 누락',
  MASK_PATTERN: '계좌번호 마스킹(* 개수나 위치) 다름',
  ITEMS_ROWS: '항목 행 수 다름',
  ITEMS_AMOUNT: '항목 금액 오독',
  ITEMS_NAME: '항목명만 오독',
  OTHER: '기타',
};

export interface FieldAccuracyRow {
  documentType: DocumentType;
  field: string;
  accuracy: Ratio;
  nullRate: Ratio;
  byLevel: Record<string, { accuracy: Ratio; nullRate: Ratio }>;
}

export interface AgreementStats {
  // 두 회차 값이 모두 있는 필드 수
  comparable: number;
  agreed: Ratio;
  // 일치한 필드 중 정답과 다른 비율
  agreedWrong: Ratio;
  // 채택 값이 틀린 비교 가능 필드 중 두 회차가 일치한 비율 (체계적 오독의 몫)
  wrongAgreed: Ratio;
}

export interface ErrorExample {
  setId: string;
  level: number;
  docId: string;
  field: string;
  expected: unknown;
  actual: unknown;
  // 다른 회차 값, 비교할 수 없으면 undefined
  otherRun?: unknown;
  agreed: boolean | null;
}

export interface PatternStat {
  pattern: ErrorPattern;
  fields: number;
  agreed: number;
  examples: ErrorExample[];
}

// 모의 주입 종류(7.3)에 대응하는 실측 문서 비율
export interface InjectionAnalog {
  kind: 'valueChange' | 'nullField' | 'formatViolation' | 'runMismatch' | 'misclassify';
  documents: Ratio;
  // 모의 주입이 가정한 문서당 확률 (7.3)
  mockAssumption: number;
}

// 두 회차가 모두 값을 냈지만 서로 다른 필드, 대형 모델 재판정(SPEC 7.5)의 입력
export interface MismatchField {
  setId: string;
  level: number;
  docId: string;
  documentType: DocumentType;
  field: string;
  expected: unknown;
  run1: unknown;
  run2: unknown;
  run1Correct: boolean;
  run2Correct: boolean;
}

export interface MismatchFieldStat {
  documentType: DocumentType;
  field: string;
  comparable: number;
  mismatched: Ratio;
  // 불일치 중 두 회차 어느 쪽도 정답이 아닌 수
  neitherCorrect: number;
}

export interface RealAnalysis {
  documents: number;
  fieldAccuracy: FieldAccuracyRow[];
  agreement: { overall: AgreementStats; byLevel: Record<string, AgreementStats>; byDocumentType: Record<string, AgreementStats> };
  documentsFullyAgreed: Ratio;
  // 첫 시도가 스키마 위반이라 재시도한 문서 비율 (분류 또는 추출)
  formatRetry: Ratio;
  patterns: PatternStat[];
  injectionAnalogs: InjectionAnalog[];
  injectionAnalogsByLevel: Record<string, InjectionAnalog[]>;
  mismatchByField: MismatchFieldStat[];
  mismatches: MismatchField[];
}

interface FieldObservation {
  setId: string;
  level: number;
  docId: string;
  type: DocumentType;
  field: string;
  expected: unknown;
  actual: unknown;
  ok: boolean;
  isNull: boolean;
  classified: boolean;
  // 두 회차 값이 모두 있을 때 일치 여부
  agreed: boolean | null;
  run1?: unknown;
  otherRun?: unknown;
  schemaFailedRun: boolean;
}

function runFields(doc: EvalDocument | undefined, index: number, type: DocumentType): Record<string, unknown> | null {
  const run = doc?.runs?.[index];
  return run?.ok === true && run.fields !== null && run.fields.type === type ? run.fields : null;
}

function observe(evalCase: EvalCase): FieldObservation[] {
  const observations: FieldObservation[] = [];
  for (const labeled of evalCase.label.documents) {
    const doc = evalCase.documents.find((d) => d.docId === labeled.docId);
    const type = labeled.fields.type;
    const first = runFields(doc, 0, type);
    const second = runFields(doc, 1, type);
    const schemaFailedRun = (doc?.runs ?? []).some((run) => !run.ok);
    for (const match of compareFields(labeled.fields, doc?.fields ?? null)) {
      const v1 = first?.[match.field] ?? null;
      const v2 = second?.[match.field] ?? null;
      const comparable = v1 !== null && v2 !== null;
      // 채택 값이 1회차면 다른 회차는 2회차, 1회차가 스키마 위반이면 비교 불가
      observations.push({
        setId: evalCase.setId,
        level: evalCase.level,
        docId: labeled.docId,
        type,
        field: match.field,
        expected: match.expected,
        actual: match.actual,
        ok: match.ok,
        isNull: match.isNull,
        classified: doc?.predictedType === type,
        agreed: comparable ? sameValue(v1, v2) : null,
        ...(comparable ? { run1: v1, otherRun: v2 } : {}),
        schemaFailedRun,
      });
    }
  }
  return observations;
}

function digitsOf(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.replace(/\D/g, '');
  return null;
}

function amountsOf(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value.map((item: { amount?: unknown } | null) => item?.amount) : null;
}

function namesOf(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value.map((item: { name?: unknown } | null) => item?.name) : null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// 틀린 필드 하나의 오답 패턴
export function classifyErrorPattern(observation: Pick<FieldObservation, 'type' | 'field' | 'expected' | 'actual' | 'classified' | 'schemaFailedRun'>): ErrorPattern {
  const { field, expected, actual } = observation;
  if (!observation.classified) return 'MISCLASSIFIED';
  if (actual === null || actual === undefined) return observation.schemaFailedRun ? 'FORMAT' : 'NULL';
  if (field === 'items') {
    const ea = amountsOf(expected);
    const aa = amountsOf(actual);
    if (ea === null || aa === null) return 'FORMAT';
    if (ea.length !== aa.length) return 'ITEMS_ROWS';
    if (!sameValue(ea, aa)) return 'ITEMS_AMOUNT';
    return sameValue(namesOf(expected), namesOf(actual)) ? 'OTHER' : 'ITEMS_NAME';
  }
  if (typeof expected !== typeof actual) return 'FORMAT';
  if (typeof expected === 'number') {
    const e = digitsOf(expected) ?? '';
    const a = digitsOf(actual) ?? '';
    return e.length === a.length ? 'DIGIT_SUBSTITUTION' : 'DIGIT_COUNT';
  }
  if (typeof expected === 'string' && typeof actual === 'string') {
    if (DATE.test(expected)) return DATE.test(actual) ? 'DATE_MISREAD' : 'FORMAT';
    if (field === 'maskedAccountNumber') {
      const e = digitsOf(expected) ?? '';
      const a = digitsOf(actual) ?? '';
      // 보이는 숫자는 같고 * 개수나 위치만 다름
      if (e === a) return 'MASK_PATTERN';
      if (e.length !== a.length) return actual.length < expected.length ? 'TRUNCATION' : 'DIGIT_COUNT';
      return 'DIGIT_SUBSTITUTION';
    }
    const strip = (s: string) => s.replace(/\s/g, '');
    if (strip(expected) === strip(actual)) return 'SPACING';
    if (actual.length < expected.length && strip(expected).includes(strip(actual))) return 'TRUNCATION';
    if ([...strip(expected)].length === [...strip(actual)].length) return 'CHAR_CONFUSION';
  }
  return 'OTHER';
}

function agreementStats(observations: readonly FieldObservation[]): AgreementStats {
  const comparable = observations.filter((o) => o.agreed !== null);
  const agreed = comparable.filter((o) => o.agreed === true);
  const wrong = comparable.filter((o) => !o.ok);
  return {
    comparable: comparable.length,
    agreed: ratio(agreed.length, comparable.length),
    agreedWrong: ratioOf(agreed, (o) => !o.ok),
    wrongAgreed: ratioOf(wrong, (o) => o.agreed === true),
  };
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

function fieldsOfType(type: DocumentType, observations: readonly FieldObservation[]): string[] {
  return [...new Set(observations.filter((o) => o.type === type).map((o) => o.field))];
}

// 문서 단위로 모의 주입 종류에 대응하는 현상이 있었는지
function documentAnalogs(evalCase: EvalCase, observations: readonly FieldObservation[]) {
  return evalCase.label.documents.map((labeled) => {
    const doc = evalCase.documents.find((d) => d.docId === labeled.docId);
    const own = observations.filter((o) => o.docId === labeled.docId);
    const classified = doc?.predictedType === labeled.fields.type;
    const runs = doc?.runs ?? [];
    const first = runFields(doc, 0, labeled.fields.type);
    const second = runFields(doc, 1, labeled.fields.type);
    return {
      misclassify: !classified,
      formatViolation: classified && runs.some((run) => !run.ok),
      formatRetry: runs.some((run) => run.attempts > 1) || (doc?.calls ?? []).some((call) => call.step === 'CLASSIFY' && !call.success),
      nullField: classified && own.some((o) => o.isNull && !o.schemaFailedRun),
      runMismatch: classified && first !== null && second !== null && own.some((o) => o.agreed === false),
      valueChange: classified && own.some((o) => o.agreed === true && !o.ok),
      fullyAgreed: classified && first !== null && second !== null && sameValue(stripType(first), stripType(second)),
    };
  });
}

function stripType(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'type'));
}

// 문서 하나에 종류 하나가 생길 모의 가정 확률, 형식 위반은 한 회차의 두 시도가 모두 실패해야 함 (7.3)
function mockAssumption(kind: InjectionAnalog['kind'], rate: number): number {
  return kind === 'formatViolation' ? 1 - (1 - rate * rate) ** 2 : rate;
}

export function analyzeRealRun(cases: readonly EvalCase[], options: { mockRate: number; examplesPerPattern?: number }): RealAnalysis {
  const examplesPerPattern = options.examplesPerPattern ?? 3;
  const observations = cases.flatMap(observe);
  const levels = [...new Set(cases.map((c) => c.level))].sort((a, b) => a - b);

  const fieldAccuracy: FieldAccuracyRow[] = DOCUMENT_TYPES.flatMap((type) =>
    fieldsOfType(type, observations).map((field) => {
      const rows = observations.filter((o) => o.type === type && o.field === field);
      return {
        documentType: type,
        field,
        accuracy: ratioOf(rows, (o) => o.ok),
        nullRate: ratioOf(rows, (o) => o.isNull),
        byLevel: Object.fromEntries(
          levels.map((level) => {
            const atLevel = rows.filter((o) => o.level === level);
            return [`L${level}`, { accuracy: ratioOf(atLevel, (o) => o.ok), nullRate: ratioOf(atLevel, (o) => o.isNull) }];
          }),
        ),
      };
    }),
  );

  const wrong = observations.filter((o) => !o.ok);
  const byPattern = groupBy(wrong, (o) => classifyErrorPattern(o));
  const patterns: PatternStat[] = ERROR_PATTERNS.filter((p) => byPattern.has(p)).map((pattern) => {
    const rows = byPattern.get(pattern) ?? [];
    return {
      pattern,
      fields: rows.length,
      agreed: rows.filter((o) => o.agreed === true).length,
      examples: rows.slice(0, examplesPerPattern).map((o) => ({
        setId: o.setId,
        level: o.level,
        docId: o.docId,
        field: o.field,
        expected: o.expected,
        actual: o.actual,
        ...(o.agreed === null ? {} : { otherRun: o.otherRun }),
        agreed: o.agreed,
      })),
    };
  });
  patterns.sort((a, b) => b.fields - a.fields);

  const docsOf = (targets: readonly EvalCase[]) => targets.flatMap((c) => documentAnalogs(c, observations.filter((o) => o.setId === c.setId && o.level === c.level)));
  const docs = docsOf(cases);
  const kinds: InjectionAnalog['kind'][] = ['valueChange', 'nullField', 'formatViolation', 'runMismatch', 'misclassify'];
  const analogsOf = (targets: ReturnType<typeof docsOf>) =>
    kinds.map((kind) => ({ kind, documents: ratioOf(targets, (d) => d[kind]), mockAssumption: mockAssumption(kind, options.mockRate) }));

  const mismatches: MismatchField[] = observations
    .filter((o) => o.agreed === false)
    .map((o) => ({
      setId: o.setId,
      level: o.level,
      docId: o.docId,
      documentType: o.type,
      field: o.field,
      expected: o.expected,
      run1: o.run1,
      run2: o.otherRun,
      run1Correct: sameValue(o.expected, o.run1),
      run2Correct: sameValue(o.expected, o.otherRun),
    }));
  const mismatchByField: MismatchFieldStat[] = DOCUMENT_TYPES.flatMap((type) =>
    fieldsOfType(type, observations).map((field) => {
      const comparable = observations.filter((o) => o.type === type && o.field === field && o.agreed !== null);
      const own = mismatches.filter((m) => m.documentType === type && m.field === field);
      return {
        documentType: type,
        field,
        comparable: comparable.length,
        mismatched: ratio(own.length, comparable.length),
        neitherCorrect: own.filter((m) => !m.run1Correct && !m.run2Correct).length,
      };
    }),
  );

  return {
    documents: docs.length,
    fieldAccuracy,
    agreement: {
      overall: agreementStats(observations),
      byLevel: Object.fromEntries(levels.map((level) => [`L${level}`, agreementStats(observations.filter((o) => o.level === level))])),
      byDocumentType: Object.fromEntries(DOCUMENT_TYPES.map((type) => [type, agreementStats(observations.filter((o) => o.type === type))])),
    },
    documentsFullyAgreed: ratioOf(docs, (d) => d.fullyAgreed),
    formatRetry: ratioOf(docs, (d) => d.formatRetry),
    patterns,
    injectionAnalogs: analogsOf(docs),
    injectionAnalogsByLevel: Object.fromEntries(levels.map((level) => [`L${level}`, analogsOf(docsOf(cases.filter((c) => c.level === level)))])),
    mismatchByField,
    mismatches,
  };
}


const ANALOG_LABELS: Record<InjectionAnalog['kind'], string> = {
  valueChange: '값 변경 (두 회차가 같은 오답)',
  nullField: 'null (스키마 통과, 필드 비어 있음)',
  formatViolation: '형식 위반 (회차 두 시도 모두 실패)',
  runMismatch: '회차 불일치',
  misclassify: '오분류',
};

const pct = (value: number) => `${(value * 100).toFixed(2)}%`;
const brief = (value: unknown) => {
  const text = JSON.stringify(value) ?? 'undefined';
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

function agreementRow(name: string, stats: AgreementStats): string[] {
  return [name, String(stats.comparable), stats.agreed.display, stats.agreedWrong.display, stats.wrongAgreed.display];
}

// 실모델 리포트 뒤에 붙이는 분석 부록
export function renderAnalysisMarkdown(analysis: RealAnalysis): string {
  const levels = Object.keys(analysis.agreement.byLevel);
  const sections = [
    '## 실모델 분석 부록',
    `문서 ${analysis.documents}건. 회차 일치는 두 회차가 모두 스키마를 통과하고 값이 둘 다 null이 아닌 필드만 비교합니다(신뢰도 1.0 조건). 두 회차 완전 일치 문서 ${analysis.documentsFullyAgreed.display}, 형식 재시도 문서 ${analysis.formatRetry.display}.`,
    '### 필드별 정확도와 null 비율',
    markdownTable(
      ['유형', '필드', '정확도', 'null', ...levels.map((l) => `${l} 정확도`)],
      analysis.fieldAccuracy.map((row) => [row.documentType, row.field, row.accuracy.display, row.nullRate.display, ...levels.map((l) => row.byLevel[l]?.accuracy.display ?? '-')]),
    ),
    '### 두 회차 일치',
    markdownTable(
      ['구분', '비교 가능 필드', '일치율', '일치 중 오답', '오답 중 일치 (체계적 오독 몫)'],
      [
        agreementRow('전체', analysis.agreement.overall),
        ...Object.entries(analysis.agreement.byLevel).map(([level, stats]) => agreementRow(level, stats)),
        ...Object.entries(analysis.agreement.byDocumentType).map(([type, stats]) => agreementRow(type, stats)),
      ],
    ),
    '### 오답 패턴',
    analysis.patterns.length === 0
      ? '오답 없음'
      : markdownTable(
          ['패턴', '오답 필드', '그중 회차 일치', '대표 사례 (정답 → 채택 값 / 다른 회차)'],
          analysis.patterns.map((p) => [
            ERROR_PATTERN_LABELS[p.pattern],
            String(p.fields),
            String(p.agreed),
            p.examples
              .map((e) => `${e.docId} L${e.level} ${e.field}: ${brief(e.expected)} → ${brief(e.actual)}${e.agreed === null ? '' : ` / ${brief(e.otherRun)}`}`)
              .join('; '),
          ]),
        ),
    '### 모의 주입 종류와 실측 비교 (문서당)',
    markdownTable(
      ['종류', '실측 문서 비율', ...levels.map((l) => `${l}`), '이전 모의 가정 (균등)'],
      analysis.injectionAnalogs.map((a) => [
        ANALOG_LABELS[a.kind],
        a.documents.display,
        ...levels.map((l) => analysis.injectionAnalogsByLevel[l]?.find((b) => b.kind === a.kind)?.documents.display ?? '-'),
        pct(a.mockAssumption),
      ]),
    ),
    '### 필드별 회차 불일치',
    markdownTable(
      ['유형', '필드', '비교 가능', '불일치', '두 회차 모두 오답'],
      analysis.mismatchByField.filter((s) => s.mismatched.numerator > 0).map((s) => [s.documentType, s.field, String(s.comparable), s.mismatched.display, String(s.neitherCorrect)]),
    ),
    `불일치 필드 ${analysis.mismatches.length}건: 1회차 정답 ${analysis.mismatches.filter((m) => m.run1Correct).length}, 2회차 정답 ${analysis.mismatches.filter((m) => m.run2Correct).length}, 둘 다 오답 ${analysis.mismatches.filter((m) => !m.run1Correct && !m.run2Correct).length}. 목록은 .analysis.json의 mismatches에 있습니다.`,
  ];
  return `${sections.join('\n\n')}\n`;
}
