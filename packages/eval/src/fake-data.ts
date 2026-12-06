import type { BillItem } from '@proofgate/schema';
import type { Rng } from './random.js';

// 합성 서류용 가짜 값, 실존 인물과 기관 목록을 쓰지 않고 음절 조합으로 생성

export const SURNAMES = ['김', '이', '박', '최', '정', '강', '조', '윤', '장', '임', '한', '오', '서', '신', '권'] as const;
export const GIVEN_SYLLABLES = [
  '가', '건', '나', '다', '도', '라', '민', '빈', '서', '소', '아', '연', '우', '윤', '은',
  '재', '준', '지', '진', '하', '현', '혜', '호', '희', '결', '솔', '율', '찬', '태', '훈',
] as const;
export const PLACE_SYLLABLES = ['가', '누', '다', '로', '마', '바', '새', '온', '울', '이', '자', '타', '파', '하', '한', '별'] as const;
export const DEPARTMENTS = ['내과', '이비인후과', '정형외과', '피부과', '안과', '가정의학과', '소아청소년과', '재활의학과'] as const;

// 진료 항목명과 금액 범위(원)
export const BILL_ITEMS = [
  { name: '진찰료', min: 10_000, max: 25_000 },
  { name: '검사료', min: 15_000, max: 120_000 },
  { name: '영상진단료', min: 30_000, max: 150_000 },
  { name: '주사료', min: 5_000, max: 40_000 },
  { name: '처치 및 수술료', min: 20_000, max: 180_000 },
  { name: '물리치료료', min: 8_000, max: 45_000 },
  { name: '약제비', min: 3_000, max: 30_000 },
] as const;

// 10원 단위 금액
export function amount(rng: Rng, min: number, max: number): number {
  return rng.int(Math.ceil(min / 10), Math.floor(max / 10)) * 10;
}

export function personName(rng: Rng): string {
  return rng.pick(SURNAMES) + rng.pick(GIVEN_SYLLABLES) + rng.pick(GIVEN_SYLLABLES);
}

export function hospitalName(rng: Rng): string {
  return `${rng.pick(PLACE_SYLLABLES)}${rng.pick(PLACE_SYLLABLES)}${rng.pick(DEPARTMENTS)}의원`;
}

// 처음부터 마스킹 형태로만 생성, 예: 302-****-***418
export function maskedAccountNumber(rng: Rng): string {
  return `${rng.int(100, 999)}-****-***${rng.int(100, 999)}`;
}

// 서로 다른 항목 1~maxItems개, 이름 중복 없이 순서 유지
export function billItems(rng: Rng, maxItems: number): BillItem[] {
  const count = rng.int(1, Math.min(maxItems, BILL_ITEMS.length));
  const chosen = new Set<number>();
  while (chosen.size < count) {
    chosen.add(rng.int(0, BILL_ITEMS.length - 1));
  }
  return [...chosen]
    .sort((a, b) => a - b)
    .map((index) => {
      const item = BILL_ITEMS[index] as (typeof BILL_ITEMS)[number];
      return { name: item.name, amount: amount(rng, item.min, item.max) };
    });
}

// 기존 값과 다른 값이 나올 때까지 생성, 위반 주입용
export function differentFrom<T>(rng: Rng, current: T, make: (rng: Rng) => T): T {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = make(rng);
    if (candidate !== current) {
      return candidate;
    }
  }
  throw new Error('다른 값 생성 실패');
}
