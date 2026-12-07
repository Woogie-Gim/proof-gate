import { describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import type { LabeledDocument } from '../label-schema.js';
import { labelFieldPaths } from './field-paths.js';
import { parseWon } from './format.js';
import { renderHtml } from './templates.js';

const { sets } = generateDataset({ seed: 42 });
const documents = sets.flatMap((set) => set.documents);

const FIELD_PATTERN = /<span class="value" data-field="([^"]+)">([^<]*)<\/span>/g;

function unescapeHtml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function shownFields(html: string): Map<string, string> {
  return new Map([...html.matchAll(FIELD_PATTERN)].map(([, path = '', text = '']) => [path, unescapeHtml(text)]));
}

describe.each([false, true])('mergeTable=%s', (mergeTable) => {
  it.each(documents.map((doc) => [doc.docId, doc] as const))('%s 표시값이 정답 라벨과 같음', (_docId, doc) => {
    const shown = shownFields(renderHtml(doc, { mergeTable }));
    const expected = labelFieldPaths(doc.fields);

    expect([...shown.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [path, value] of expected) {
      const text = shown.get(path);
      if (typeof value === 'number') {
        expect(parseWon(text ?? ''), path).toBe(value);
      } else {
        expect(text, path).toBe(value);
      }
    }
  });
});

describe('유형별 표기', () => {
  it('문서 유형 4종을 모두 렌더링', () => {
    const types = new Set(documents.map((doc) => doc.fields.type));
    expect(types).toEqual(new Set(['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT', 'BANK_COPY']));
  });

  it('계좌번호는 마스킹 문자열 그대로 표시', () => {
    for (const doc of documents) {
      if (doc.fields.type === 'BANK_COPY') {
        const shown = shownFields(renderHtml(doc, { mergeTable: false })).get('maskedAccountNumber');
        expect(shown).toBe(doc.fields.maskedAccountNumber);
        expect(shown).toContain('*');
      }
    }
  });

  it('날짜는 ISO 형식', () => {
    const doc = documents.find((d) => d.fields.type === 'RECEIPT');
    expect(doc).toBeDefined();
    const shown = shownFields(renderHtml(doc as LabeledDocument, { mergeTable: false })).get('treatmentDate');
    expect(shown).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('세부내역서 mergeTable은 머리글을 병합', () => {
    const bill = documents.find((d) => d.fields.type === 'ITEMIZED_BILL') as LabeledDocument;
    expect(renderHtml(bill, { mergeTable: true })).toContain('<th colspan="3">');
    expect(renderHtml(bill, { mergeTable: false })).not.toContain('<th colspan="3">');
  });

  it('값의 HTML 특수문자는 이스케이프', () => {
    const doc: LabeledDocument = {
      docId: 'set-9999-BANK_COPY',
      fields: { type: 'BANK_COPY', accountHolder: '<b>가명</b>', maskedAccountNumber: '000-****-0000' },
    };
    const html = renderHtml(doc, { mergeTable: false });
    expect(html).not.toContain('<b>가명</b>');
    expect(shownFields(html).get('accountHolder')).toBe('<b>가명</b>');
  });
});
