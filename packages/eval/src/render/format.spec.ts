import { describe, expect, it } from 'vitest';
import { escapeHtml, formatDate, formatWon, parseWon } from './format.js';

describe('formatWon', () => {
  it.each([
    [0, '0원'],
    [980, '980원'],
    [48000, '48,000원'],
    [1234567, '1,234,567원'],
  ])('%d -> %s', (value, text) => {
    expect(formatWon(value)).toBe(text);
  });

  it.each([-1, 1500.5, Number.NaN])('%s 거부', (value) => {
    expect(() => formatWon(value)).toThrow();
  });

  it.each([0, 10, 999, 1000, 48000, 1_000_000, 987_654_320])('parseWon(formatWon(%d)) 왕복', (value) => {
    expect(parseWon(formatWon(value))).toBe(value);
  });

  it.each(['48000원', '48,000', '4,8000원', '₩48,000', ''])('형식 외 "%s" 는 null', (text) => {
    expect(parseWon(text)).toBeNull();
  });
});

describe('formatDate', () => {
  it('ISO 날짜를 그대로 표기', () => {
    expect(formatDate('2026-11-15')).toBe('2026-11-15');
  });
});

describe('escapeHtml', () => {
  it('태그와 따옴표 이스케이프', () => {
    expect(escapeHtml(`<b>"가"&'나'</b>`)).toBe('&lt;b&gt;&quot;가&quot;&amp;&#39;나&#39;&lt;/b&gt;');
  });
});
