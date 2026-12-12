import { addDays, createRng, deriveSeed, type Rng } from '@proofgate/eval';
import { DOCUMENT_TYPES, type DocumentType, type ExtractedDocument } from '@proofgate/schema';

// 모의 제공자 오류 주입, SPEC 7.3. 결정마다 시드, 파일 해시, 종류로 독립 난수열을 파생해 같은 시드면 같은 결과

export const ERROR_KINDS = ['valueChange', 'nullField', 'formatViolation', 'runMismatch', 'misclassify'] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

export interface InjectionConfig {
  seed: number;
  rates: Record<ErrorKind, number>;
}

// 모의 주입 종류별 비율, 평가 기본은 realistic, 검출 경로 스트레스 확인은 stress (SPEC 7.3)
export const INJECTION_RATE = { realistic: 0.03, stress: 0.15 } as const;

export function uniformRates(rate: number): Record<ErrorKind, number> {
  return { valueChange: rate, nullField: rate, formatViolation: rate, runMismatch: rate, misclassify: rate };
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

// 해당 종류 오류를 이 파일(과 회차, 시도)에 주입할지
function fires(config: InjectionConfig, fileHash: string, kind: ErrorKind, ...extra: number[]): boolean {
  return rngFor(config, fileHash, kind, ...extra, 0).chance(config.rates[kind]);
}

// type을 제외한 필드 키 중 하나
function pickField(rng: Rng, fields: Fields): string {
  return rng.pick(Object.keys(fields).filter((key) => key !== 'type'));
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
export function classifyWithInjection(config: InjectionConfig, fileHash: string, truth: DocumentType): DocumentType {
  if (!fires(config, fileHash, 'misclassify')) {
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
): unknown {
  let fields: Fields = structuredClone(truth);

  if (fires(config, fileHash, 'valueChange')) {
    const rng = rngFor(config, fileHash, 'valueChange', 1);
    const key = pickField(rng, fields);
    fields[key] = perturb(fields[key], rng);
  }
  if (fires(config, fileHash, 'nullField')) {
    fields[pickField(rngFor(config, fileHash, 'nullField', 1), fields)] = null;
  }
  if (runNo === 2 && fires(config, fileHash, 'runMismatch')) {
    const rng = rngFor(config, fileHash, 'runMismatch', 1);
    const key = pickField(rng, fields);
    fields[key] = perturb(fields[key], rng);
  }
  if (fires(config, fileHash, 'formatViolation', runNo, attempt)) {
    fields = violateFormat(fields);
  }
  return fields;
}

// 파일에 주입되는 오류 종류 목록, 형식 위반은 재시도까지 실패한 회차가 있을 때만 포함
export function planInjections(config: InjectionConfig, fileHash: string): ErrorKind[] {
  const kinds: ErrorKind[] = [];
  if (fires(config, fileHash, 'misclassify')) kinds.push('misclassify');
  if (fires(config, fileHash, 'valueChange')) kinds.push('valueChange');
  if (fires(config, fileHash, 'nullField')) kinds.push('nullField');
  if (fires(config, fileHash, 'runMismatch')) kinds.push('runMismatch');
  const doubleFormatFailure = [1, 2].some(
    (runNo) => fires(config, fileHash, 'formatViolation', runNo, 1) && fires(config, fileHash, 'formatViolation', runNo, 2),
  );
  if (doubleFormatFailure) kinds.push('formatViolation');
  return kinds;
}
