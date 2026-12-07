import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import type { LabeledDocument } from '../label-schema.js';
import { escapeHtml, formatDate, formatWon } from './format.js';

// 문서 유형별 A4 HTML 템플릿, 값 칸에는 라벨 경로를 data-field로 표시

export interface TemplateOptions {
  // L3 열화: 세부내역서 표 머리글 병합과 격자선 제거
  mergeTable: boolean;
}

// CSS 픽셀 기준 A4 (96dpi), 297mm는 1122.5px이므로 PDF가 두 쪽으로 넘어가지 않게 내림
export const PAGE_WIDTH = 794;
export const PAGE_HEIGHT = 1122;

// L3 회전(최대 4도)과 여백 잘림(최대 5%)이 겹쳐도 내용이 남도록 둔 여백
const PADDING_X = 80;
const PADDING_Y = 96;

type FieldsOf<K extends DocumentType> = Extract<ExtractedDocument, { type: K }>;

// 정답 라벨에는 null이 없음, 타입 좁히기용
function present<T>(value: T | null, path: string): T {
  if (value === null) {
    throw new Error(`라벨 값이 비어 있음: ${path}`);
  }
  return value;
}

function field(path: string, text: string): string {
  return `<span class="value" data-field="${escapeHtml(path)}">${escapeHtml(text)}</span>`;
}

function row(label: string, path: string, text: string): string {
  return `<tr><th>${escapeHtml(label)}</th><td>${field(path, text)}</td></tr>`;
}

const STYLE = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { background: #fff; }
body { font-family: 'Malgun Gothic', 'Noto Sans CJK KR', 'Noto Sans KR', sans-serif; color: #111; }
.page { width: ${PAGE_WIDTH}px; height: ${PAGE_HEIGHT}px; padding: ${PADDING_Y}px ${PADDING_X}px; background: #fff; display: flex; flex-direction: column; gap: 28px; }
h1 { font-size: 30px; text-align: center; letter-spacing: 8px; padding-bottom: 14px; border-bottom: 3px double #111; }
h2 { font-size: 17px; margin-bottom: 8px; }
.meta { font-size: 13px; color: #444; display: flex; justify-content: space-between; }
table { width: 100%; border-collapse: collapse; font-size: 16px; }
.form th, .form td { border: 1px solid #333; padding: 12px 14px; text-align: left; }
.form th { width: 32%; background: #f1f1f1; font-weight: 600; }
.items th, .items td { border: 1px solid #333; padding: 10px 12px; }
.items thead th { background: #f1f1f1; }
.items .num { width: 12%; text-align: center; }
.items .amount { text-align: right; }
.items tfoot th, .items tfoot td { font-weight: 700; background: #fafafa; }
.items.merged th, .items.merged td { border: none; }
.items.merged thead th { border-bottom: 1px solid #333; text-align: left; }
.note { font-size: 14px; line-height: 1.7; }
.sign { margin-top: auto; text-align: right; font-size: 15px; }
.footer { font-size: 11px; color: #777; text-align: center; }
`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main class="page">
<h1>${escapeHtml(title)}</h1>
${body}
<p class="footer">합성 평가용 가상 서류, 실제 개인정보 없음</p>
</main></body>
</html>`;
}

const templates = {
  CLAIM_FORM: (doc: FieldsOf<'CLAIM_FORM'>) =>
    page(
      '보험금 청구서',
      `<div class="meta"><span>상품: 실손의료보험 (가상)</span><span>접수 구분: 통원</span></div>
<section><h2>청구 내용</h2><table class="form">
${row('청구인', 'claimant', present(doc.claimant, 'claimant'))}
${row('청구일', 'claimDate', formatDate(present(doc.claimDate, 'claimDate')))}
${row('청구 금액', 'claimAmount', formatWon(present(doc.claimAmount, 'claimAmount')))}
${row('예금주', 'accountHolder', present(doc.accountHolder, 'accountHolder'))}
</table></section>
<p class="note">위 청구인은 보험약관에 따라 보험금을 청구하며, 기재한 내용이 사실과 다르지 않음을 확인합니다.</p>
<p class="sign">청구인 서명 (인)</p>`,
    ),

  ITEMIZED_BILL: (doc: FieldsOf<'ITEMIZED_BILL'>, options: TemplateOptions) => {
    const items = present(doc.items, 'items');
    const head = options.mergeTable
      ? '<tr><th colspan="3">진료 항목 및 금액</th></tr>'
      : '<tr><th class="num">번호</th><th>항목</th><th class="amount">금액</th></tr>';
    const body = items
      .map(
        (item, index) =>
          `<tr><td class="num">${index + 1}</td><td>${field(`items.${index}.name`, present(item.name, `items.${index}.name`))}</td>` +
          `<td class="amount">${field(`items.${index}.amount`, formatWon(present(item.amount, `items.${index}.amount`)))}</td></tr>`,
      )
      .join('\n');
    return page(
      '진료비 세부내역서',
      `<section><table class="form">
${row('요양기관', 'hospital', present(doc.hospital, 'hospital'))}
${row('진료일', 'treatmentDate', formatDate(present(doc.treatmentDate, 'treatmentDate')))}
</table></section>
<section><h2>세부 항목</h2><table class="items${options.mergeTable ? ' merged' : ''}">
<thead>${head}</thead>
<tbody>
${body}
</tbody>
<tfoot><tr><th colspan="2">합계</th><td class="amount">${field('total', formatWon(present(doc.total, 'total')))}</td></tr></tfoot>
</table></section>
<p class="sign">요양기관 직인</p>`,
    );
  },

  RECEIPT: (doc: FieldsOf<'RECEIPT'>) =>
    page(
      '진료비 영수증',
      `<div class="meta"><span>외래</span><span>영수증 번호: 가상</span></div>
<section><table class="form">
${row('환자 성명', 'patientName', present(doc.patientName, 'patientName'))}
${row('요양기관', 'hospital', present(doc.hospital, 'hospital'))}
${row('진료일', 'treatmentDate', formatDate(present(doc.treatmentDate, 'treatmentDate')))}
${row('납부한 금액', 'paidAmount', formatWon(present(doc.paidAmount, 'paidAmount')))}
</table></section>
<p class="note">위 금액을 정히 영수합니다.</p>
<p class="sign">수납자 (인)</p>`,
    ),

  BANK_COPY: (doc: FieldsOf<'BANK_COPY'>) =>
    page(
      '통장 사본',
      `<div class="meta"><span>가상은행</span><span>보통예금</span></div>
<section><table class="form">
${row('예금주', 'accountHolder', present(doc.accountHolder, 'accountHolder'))}
${row('계좌번호', 'maskedAccountNumber', present(doc.maskedAccountNumber, 'maskedAccountNumber'))}
</table></section>
<p class="note">계좌번호는 마스킹된 형태로만 표시합니다.</p>`,
    ),
} as const satisfies { [K in DocumentType]: (doc: FieldsOf<K>, options: TemplateOptions) => string };

export function renderHtml(doc: LabeledDocument, options: TemplateOptions): string {
  const { fields } = doc;
  switch (fields.type) {
    case 'CLAIM_FORM':
      return templates.CLAIM_FORM(fields);
    case 'ITEMIZED_BILL':
      return templates.ITEMIZED_BILL(fields, options);
    case 'RECEIPT':
      return templates.RECEIPT(fields);
    case 'BANK_COPY':
      return templates.BANK_COPY(fields);
  }
}
