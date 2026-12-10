// 규칙용 UTC ISO 날짜(YYYY-MM-DD) 계산, 로컬 타임존에 따른 날짜 밀림 방지

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parse(date: string): Date {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!ISO_DATE.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`잘못된 ISO 날짜: ${date}`);
  }
  return parsed;
}

// 2월 29일 + n년이 평년이면 3월 1일로 넘어감 (Date.setUTCFullYear 규칙)
export function addYears(date: string, years: number): string {
  const parsed = parse(date);
  parsed.setUTCFullYear(parsed.getUTCFullYear() + years);
  return parsed.toISOString().slice(0, 10);
}

// a가 b보다 늦은 날짜인지
export function isAfter(a: string, b: string): boolean {
  return parse(a).getTime() > parse(b).getTime();
}
