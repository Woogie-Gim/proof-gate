// 서류 화면 표기 규칙, SPEC 6.3 (금액 48,000원, 날짜 ISO, 계좌번호 마스킹 원문)

const WON_PATTERN = /^\d{1,3}(,\d{3})*원$/;

export function formatWon(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`표기할 수 없는 금액: ${value}`);
  }
  return `${value.toLocaleString('en-US')}원`;
}

// 표기된 금액을 원 단위 정수로 되돌림, 형식이 다르면 null
export function parseWon(text: string): number | null {
  const trimmed = text.trim();
  return WON_PATTERN.test(trimmed) ? Number(trimmed.replace(/[,원]/g, '')) : null;
}

export function formatDate(value: string): string {
  return value;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
