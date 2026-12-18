import { isDeepStrictEqual } from 'node:util';
import { addDays, createRng, deriveSeed, type Rng } from '@proofgate/eval';
import { DOCUMENT_TYPES, type DocumentType, type ExtractedDocument } from '@proofgate/schema';

// 모의 제공자 오류 주입, SPEC 7.3. 결정마다 시드, 파일 해시, 종류로 독립 난수열을 파생해 같은 시드면 같은 결과

export const ERROR_KINDS = ['valueChange', 'nullField', 'formatViolation', 'runMismatch', 'misclassify'] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

// uniform은 모든 필드를 고르게 기존 변형(금액 증감, 날짜 이동, 임의 글자 교체)으로, realistic은 실측 오답 형태(SPEC 7.3)
export type PerturbStyle = 'uniform' | 'realistic';

export interface InjectionConfig {
  seed: number;
  // 기본 비율, 단계별 비율이 있으면 그 단계는 단계 값을 씀
  rates: Record<ErrorKind, number>;
  levelRates?: Partial<Record<number, Record<ErrorKind, number>>>;
  style?: PerturbStyle;
  // realistic에서 값 변경과 회차 불일치가 금액, 날짜, 항목을 고를 확률 (나머지는 문자열 필드)
  numericShare?: number;
  // 모의 대형 모델 판정의 오답 비율, 근거 없는 가정 (SPEC 7.3 모의 판정)
  judgeErrorRate?: number;
}

// 균등 주입 종류별 비율, 이전 기준선 비교용 uniform과 검출 경로 확인용 stress (SPEC 7.3)
export const INJECTION_RATE = { uniform: 0.03, stress: 0.15 } as const;

export function uniformRates(rate: number): Record<ErrorKind, number> {
  return { valueChange: rate, nullField: rate, formatViolation: rate, runMismatch: rate, misclassify: rate };
}

// 실모델 기준선 50세트의 단계별 실측 문서 비율 (SPEC 7.3 realistic 표, 6.7)
const REALISTIC_LEVEL_RATES: Record<number, Record<ErrorKind, number>> = {
  1: { valueChange: 0.01, nullField: 0.005, formatViolation: 0.005, runMismatch: 0.015, misclassify: 0.005 },
  2: { valueChange: 0.015, nullField: 0.005, formatViolation: 0.005, runMismatch: 0.031, misclassify: 0.005 },
  3: { valueChange: 0.077, nullField: 0.01, formatViolation: 0.005, runMismatch: 0.138, misclassify: 0.005 },
};
// 단계를 모를 때 쓰는 기본 비율, 세 단계 실측 전체 비율
const REALISTIC_RATES: Record<ErrorKind, number> = { valueChange: 0.034, nullField: 0.005, formatViolation: 0.005, runMismatch: 0.061, misclassify: 0.005 };
// 실측 오답 중 금액류(항목 금액 행 밀림, total null) 비율
const REALISTIC_NUMERIC_SHARE = 0.1;

export const INJECTION_PROFILES = ['realistic', 'uniform', 'stress'] as const;
export type InjectionProfile = (typeof INJECTION_PROFILES)[number];

// 이름으로 주입 설정 구성, uniform만 비율을 바꿀 수 있음
export function injectionProfile(name: InjectionProfile, seed: number, uniformRate: number = INJECTION_RATE.uniform): InjectionConfig {
  switch (name) {
    case 'realistic':
      return { seed, rates: REALISTIC_RATES, levelRates: REALISTIC_LEVEL_RATES, style: 'realistic', numericShare: REALISTIC_NUMERIC_SHARE };
    case 'uniform':
      return { seed, rates: uniformRates(uniformRate), style: 'uniform' };
    case 'stress':
      return { seed, rates: uniformRates(INJECTION_RATE.stress), style: 'uniform' };
  }
}

// 리포트 재현 정보용 비율 목록, 단계별 비율은 "L3 runMismatch" 같은 키로 펼침
export function describeRates(config: InjectionConfig): Record<string, number> {
  const levels = Object.entries(config.levelRates ?? {}).flatMap(([level, rates]) =>
    Object.entries(rates ?? {}).map(([kind, rate]) => [`L${level} ${kind}`, rate] as const),
  );
  return levels.length > 0 ? { ...Object.fromEntries(levels), numericShare: config.numericShare ?? 0 } : { ...config.rates };
}

export const NO_INJECTION: InjectionConfig = {
  seed: 0,
  rates: { valueChange: 0, nullField: 0, formatViolation: 0, runMismatch: 0, misclassify: 0 },
};

const DIGIT = /[0-9]/;
const HANGUL = /[가-힣]/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HANGUL_START = 0xac00;
const HANGUL_COUNT = 11172;

type Fields = Record<string, unknown>;

function rngFor(config: InjectionConfig, fileHash: string, kind: ErrorKind, ...extra: number[]): Rng {
  return createRng(deriveSeed(config.seed, fileHash, kind, ...extra));
}

// 문서의 열화 단계에 적용할 종류별 비율, 단계를 모르거나 단계 값이 없으면 기본 비율
export function rateFor(config: InjectionConfig, kind: ErrorKind, level: number | undefined): number {
  return (level === undefined ? undefined : config.levelRates?.[level]?.[kind]) ?? config.rates[kind];
}

// 해당 종류 오류를 이 파일(과 회차, 시도)에 주입할지, 난수열은 단계와 무관해 비율만 단계별로 다름
function fires(config: InjectionConfig, fileHash: string, kind: ErrorKind, level: number | undefined, ...extra: number[]): boolean {
  return rngFor(config, fileHash, kind, ...extra, 0).chance(rateFor(config, kind, level));
}

// type을 제외한 필드 키 중 하나
function pickField(rng: Rng, fields: Fields): string {
  return rng.pick(Object.keys(fields).filter((key) => key !== 'type'));
}

// 날짜가 아닌 문자열 필드 (이름, 기관명, 마스킹 계좌번호)
function textFields(fields: Fields): string[] {
  return Object.keys(fields).filter((key) => key !== 'type' && typeof fields[key] === 'string' && !ISO_DATE.test(fields[key]));
}

// realistic은 numericShare 확률로만 금액, 날짜, 항목을 고르고 나머지는 문자열 필드
function pickTarget(config: InjectionConfig, rng: Rng, fields: Fields): string {
  if (config.style !== 'realistic') return pickField(rng, fields);
  const text = textFields(fields);
  const numericRoll = rng.next();
  if (text.length === 0 || numericRoll < (config.numericShare ?? 0)) {
    const others = Object.keys(fields).filter((key) => key !== 'type' && !text.includes(key));
    return others.length > 0 ? rng.pick(others) : pickField(rng, fields);
  }
  return rng.pick(text);
}

function changeValue(config: InjectionConfig, key: string, value: unknown, rng: Rng): unknown {
  if (config.style === 'realistic' && typeof value === 'string' && !ISO_DATE.test(value)) {
    return key === 'maskedAccountNumber' ? changeMaskCount(value, rng) : confuseVowel(value, rng);
  }
  return perturb(value, rng);
}

// 실측에서 혼동한 중성 쌍 (ㅗ ㅜ ㅡ, ㅐ ㅔ, ㅏ ㅑ, ㅓ ㅕ, ㅛ ㅠ, ㅣ ㅢ), 인덱스는 유니코드 중성 순서
const VOWEL_CONFUSION: Record<number, number[]> = {
  0: [2], 1: [5], 2: [0], 4: [6], 5: [1], 6: [4], 8: [13, 18], 12: [17], 13: [8, 18], 17: [12], 18: [8, 13], 19: [20], 20: [19],
};
const JUNG_COUNT = 21;
const JONG_COUNT = 28;

// 한글 음절 하나의 중성만 비슷한 모음으로 바꿈, 바꿀 음절이 없으면 기존 글자 교체
export function confuseVowel(value: string, rng: Rng): string {
  const chars = [...value];
  const positions = chars.flatMap((char, index) => {
    if (!HANGUL.test(char)) return [];
    const jung = Math.floor(((char.codePointAt(0) ?? HANGUL_START) - HANGUL_START) / JONG_COUNT) % JUNG_COUNT;
    return VOWEL_CONFUSION[jung] === undefined ? [] : [index];
  });
  if (positions.length === 0) return changeText(value, rng);
  const index = rng.pick(positions);
  const offset = (chars[index]?.codePointAt(0) ?? HANGUL_START) - HANGUL_START;
  const jung = Math.floor(offset / JONG_COUNT) % JUNG_COUNT;
  const target = rng.pick(VOWEL_CONFUSION[jung] ?? [jung]);
  chars[index] = String.fromCodePoint(HANGUL_START + offset + (target - jung) * JONG_COUNT);
  return chars.join('');
}

// 마스킹 구간 하나의 * 개수를 1 늘리거나 줄임, 보이는 숫자는 유지 (실측 오독 형태)
export function changeMaskCount(value: string, rng: Rng): string {
  const runs = [...value.matchAll(/\*+/g)];
  if (runs.length === 0) return changeText(value, rng);
  const run = rng.pick(runs);
  const start = run.index;
  const length = run[0].length;
  const next = length > 1 && rng.chance(0.5) ? length - 1 : length + 1;
  return `${value.slice(0, start)}${'*'.repeat(next)}${value.slice(start + length)}`;
}

// 숫자와 한글 위치 중 한 글자를 같은 종류의 다른 글자로 교체, 마스킹 형식은 유지
function changeText(value: string, rng: Rng): string {
  const chars = [...value];
  const positions = chars.flatMap((char, index) => (DIGIT.test(char) || HANGUL.test(char) ? [index] : []));
  if (positions.length === 0) {
    return `${value}가`;
  }
  const index = rng.pick(positions);
  const current = chars[index] ?? '';
  if (DIGIT.test(current)) {
    chars[index] = String((Number(current) + rng.int(1, 9)) % 10);
  } else {
    const offset = (current.codePointAt(0) ?? HANGUL_START) - HANGUL_START;
    chars[index] = String.fromCodePoint(HANGUL_START + ((offset + rng.int(1, HANGUL_COUNT - 1)) % HANGUL_COUNT));
  }
  return chars.join('');
}

// 원래 값과 반드시 다른 같은 형식의 값, 금액 10~30% 증감, 날짜 1~5일 이동, 텍스트 1자 교체
export function perturb(value: unknown, rng: Rng): unknown {
  if (typeof value === 'number') {
    const delta = Math.max(1000, Math.round(value * (0.1 + 0.2 * rng.next())));
    return rng.chance(0.5) || value - delta < 0 ? value + delta : value - delta;
  }
  if (typeof value === 'string') {
    if (ISO_DATE.test(value)) {
      return addDays(value, rng.int(1, 5) * (rng.chance(0.5) ? 1 : -1));
    }
    return changeText(value, rng);
  }
  if (Array.isArray(value) && value.length > 0) {
    const items: unknown[] = structuredClone(value);
    const index = rng.int(0, items.length - 1);
    const item = items[index];
    if (typeof item === 'object' && item !== null) {
      const fields = item as Fields;
      const key = rng.pick(Object.keys(fields));
      items[index] = { ...fields, [key]: perturb(fields[key], rng) };
    }
    return items;
  }
  return value;
}

// 금액 필드를 표시 형식 문자열로 바꾸고, 금액이 없는 유형은 필수 키를 지워 스키마 위반 유발
function violateFormat(fields: Fields): Fields {
  const amountKey = Object.keys(fields).find((key) => typeof fields[key] === 'number');
  if (amountKey !== undefined) {
    return { ...fields, [amountKey]: `${(fields[amountKey] as number).toLocaleString('en-US')}원` };
  }
  const rest = { ...fields };
  const requiredKey = Object.keys(rest).find((key) => key !== 'type');
  if (requiredKey !== undefined) {
    delete rest[requiredKey];
  }
  return rest;
}

// 분류 결과, 오분류가 걸리면 정답이 아닌 유형 중 하나
export function classifyWithInjection(config: InjectionConfig, fileHash: string, truth: DocumentType, level?: number): DocumentType {
  if (!fires(config, fileHash, 'misclassify', level)) {
    return truth;
  }
  return rngFor(config, fileHash, 'misclassify', 1).pick(DOCUMENT_TYPES.filter((type) => type !== truth));
}

// 추출 결과, 값 변경과 null은 회차와 무관하게 같은 필드에, 회차 불일치는 2회차에만, 형식 위반은 시도마다 독립
export function extractWithInjection(
  config: InjectionConfig,
  fileHash: string,
  truth: ExtractedDocument,
  runNo: number,
  attempt: number,
  level?: number,
): unknown {
  let fields: Fields = structuredClone(truth);

  if (fires(config, fileHash, 'valueChange', level)) {
    const rng = rngFor(config, fileHash, 'valueChange', 1);
    const key = pickTarget(config, rng, fields);
    fields[key] = changeValue(config, key, fields[key], rng);
  }
  if (fires(config, fileHash, 'nullField', level)) {
    fields[pickField(rngFor(config, fileHash, 'nullField', 1), fields)] = null;
  }
  if (runNo === 2 && fires(config, fileHash, 'runMismatch', level)) {
    const rng = rngFor(config, fileHash, 'runMismatch', 1);
    const key = pickTarget(config, rng, fields);
    fields[key] = changeValue(config, key, fields[key], rng);
  }
  if (fires(config, fileHash, 'formatViolation', level, runNo, attempt)) {
    fields = violateFormat(fields);
  }
  return fields;
}

// 파일에 주입되는 오류 종류 목록, 형식 위반은 재시도까지 실패한 회차가 있을 때만 포함
export function planInjections(config: InjectionConfig, fileHash: string, level?: number): ErrorKind[] {
  const kinds: ErrorKind[] = [];
  if (fires(config, fileHash, 'misclassify', level)) kinds.push('misclassify');
  if (fires(config, fileHash, 'valueChange', level)) kinds.push('valueChange');
  if (fires(config, fileHash, 'nullField', level)) kinds.push('nullField');
  if (fires(config, fileHash, 'runMismatch', level)) kinds.push('runMismatch');
  const doubleFormatFailure = [1, 2].some(
    (runNo) => fires(config, fileHash, 'formatViolation', level, runNo, 1) && fires(config, fileHash, 'formatViolation', level, runNo, 2),
  );
  if (doubleFormatFailure) kinds.push('formatViolation');
  return kinds;
}

// 판정 형식 위반 난수열을 추출 시도와 구분하는 값
const JUDGE_SALT = 7;

// 모의 판정 출력 { value }, 정답을 돌려주되 judgeErrorRate 비율로 오답 (SPEC 7.3 모의 판정)
// 오답은 정답이 아닌 후보(두 회차 값)가 있으면 그 값, 없으면 정답 변형. 형식 위반은 추출과 같은 비율로 시도마다 주입
export function judgeWithInjection(
  config: InjectionConfig,
  fileHash: string,
  truth: ExtractedDocument,
  field: string,
  candidates: readonly unknown[],
  attempt: number,
  level?: number,
): unknown {
  const fields: Fields = truth;
  const fieldIndex = Object.keys(fields).indexOf(field);
  const truthValue = fields[field] ?? null;
  if (fires(config, fileHash, 'formatViolation', level, JUDGE_SALT, fieldIndex, attempt)) {
    return { answer: truthValue };
  }
  const rng = createRng(deriveSeed(config.seed, fileHash, 'judge', fieldIndex));
  if (!rng.chance(config.judgeErrorRate ?? 0)) {
    return { value: truthValue };
  }
  const wrong = candidates.find((candidate) => candidate !== null && !isDeepStrictEqual(candidate, truthValue));
  return { value: wrong !== undefined ? wrong : changeValue(config, field, truthValue, rng) };
}
