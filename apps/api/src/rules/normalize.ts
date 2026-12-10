// 이름과 기관명 비교용 정규화, 앞뒤와 내부 공백을 모두 제거
export function normalizeName(value: string): string {
  return value.replace(/\s+/g, '');
}

export function sameName(a: string, b: string): boolean {
  return normalizeName(a) === normalizeName(b);
}
