import { type INestApplication, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import type { ExtractedDocument } from '@proofgate/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../auth/access';
import { AccessGuard } from '../auth/access.guard';
import { PostingTriggerService } from '../posting/posting-trigger.service';
import { PrismaService } from '../prisma/prisma.service';
import { ClaimRevalidationService } from './claim-revalidation';
import type { ReviewSnapshot } from './review-snapshot';
import { ReviewController } from './review.controller';
import { ReviewService } from './review.service';

const uuid = (n: number) => `019b0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TASK = uuid(100);
const DOC = uuid(200);
const CLAIM = uuid(300);
const PRIOR_CLAIM = uuid(301);
const FILE_HASH = 'a'.repeat(64);
const USERS: AuthUser[] = [
  { id: uuid(1), name: '업로더', role: 'UPLOADER' },
  { id: uuid(2), name: '검수자1', role: 'REVIEWER' },
  { id: uuid(3), name: '검수자2', role: 'REVIEWER' },
  { id: uuid(4), name: '관리자', role: 'ADMIN' },
];
const [UPLOADER, REVIEWER, REVIEWER2, ADMIN] = USERS.map((user) => user.id) as [string, string, string, string];

const SNAPSHOT: ReviewSnapshot = {
  fields: { type: 'CLAIM_FORM', claimant: '홍길순', claimDate: '2026-10-07', claimAmount: 48_123, accountHolder: '홍길순' },
  fieldDetails: {
    claimant: { source: 'pending', confidence: 0.5 },
    claimDate: { source: 'agree', confidence: 1 },
    claimAmount: { source: 'agree', confidence: 1 },
    accountHolder: { source: 'agree', confidence: 0.97 },
  },
  formatViolations: [],
  documentConfidence: 0.5,
  threshold: 0.8,
  confidenceVersion: 'confidence-v2',
  model: 'mock-small',
  promptVersion: 'extract-v1',
};

type Row = Record<string, unknown>;

// 같은 claim의 다른 서류와 앞선 claim 문서, fields가 undefined면 재판정 값이 없는 예전 문서
interface OtherDoc { id: string; claimId: string; type: string | null; status: string; fileHash: string; fields: ExtractedDocument | null | undefined; corrections: unknown[]; duplicateOf?: string[] }

const billOf = (amount: number): ExtractedDocument => ({ type: 'ITEMIZED_BILL', hospital: '온울내과의원', treatmentDate: '2026-10-07', items: [{ name: '진찰료', amount }], total: amount });
const RECEIPT: ExtractedDocument = { type: 'RECEIPT', hospital: '온울내과의원', treatmentDate: '2026-10-07', patientName: '홍길순', paidAmount: 48_123 };
const other = (n: number, claimId: string, fields: ExtractedDocument): OtherDoc => ({
  id: uuid(n), claimId, type: fields.type, status: 'AUTO_APPROVED', fileHash: String(n).padStart(64, '0'), fields, corrections: [],
});

// 검수 서비스가 쓰는 Prisma 호출만 구현한 메모리 DB, 트랜잭션 실패 시 자기 변경만 되돌림
class MemoryDb {
  readonly task: Row = {
    id: TASK, documentId: DOC, priority: 0, reasons: ['R-01', 'LOW_CONFIDENCE'], snapshot: SNAPSHOT, corrections: [], acknowledgements: [],
    status: 'OPEN', version: 0, assignedTo: null, createdAt: new Date('2026-12-24T00:00:00Z'),
  };
  readonly doc: Row = {
    id: DOC, claimId: CLAIM, type: 'CLAIM_FORM', status: 'NEEDS_REVIEW', fileHash: FILE_HASH,
    validations: [
      { ruleId: 'R-01', passed: false, detail: { applicable: true, code: 'TOTAL_MISMATCH', evidence: [] } },
      { ruleId: 'R-05', passed: true, detail: { applicable: true, code: null, evidence: [] } },
      { ruleId: 'R-09', passed: true, detail: { applicable: false, code: null, evidence: [] } },
    ],
  };
  readonly bill = other(201, CLAIM, billOf(48_123));
  readonly receipt = other(202, CLAIM, RECEIPT);
  extra: OtherDoc | null = null;
  priors: OtherDoc[] = [];
  // 청구서 VALIDATE 결과의 값
  values: ExtractedDocument | null | undefined = SNAPSHOT.fields;
  decisions: Row[] = [];
  audits: Row[] = [];
  failAudit = false;
  // 지정한 수의 조회가 모일 때까지 응답을 미뤄 같은 version을 읽게 함
  private gate: { left: number; open: () => void; opened: Promise<void> } | null = null;

  holdReads(count: number): void {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    this.gate = { left: count, open, opened };
  }

  client(undo: (() => void)[] = []) {
    const update = (row: Row, data: Row) => {
      const before = { ...row };
      for (const [key, value] of Object.entries(data)) {
        row[key] = key === 'version' ? (row.version as number) + 1 : value;
      }
      undo.push(() => Object.assign(row, before));
      return { count: 1 };
    };
    const append = (list: Row[], data: Row) => {
      list.push(data);
      undo.push(() => void list.splice(list.indexOf(data), 1));
      return Promise.resolve(data);
    };
    const isOpen = () => this.task.status !== 'DONE' && this.doc.status === 'NEEDS_REVIEW';
    const read = () => ({ ...this.task, document: { ...this.doc } });
    const include = (doc: OtherDoc): Row => ({
      ...doc,
      claim: { documents: this.priors.filter((prior) => prior.claimId === doc.claimId).map(({ status }) => ({ status })) },
      pipelineSteps: [{ result: doc.fields === undefined ? {} : { fields: doc.fields } }],
      reviewTasks: [{ corrections: doc.corrections }],
      validations: doc.duplicateOf === undefined ? [] : [{ detail: { duplicateOf: doc.duplicateOf } }],
    });
    return {
      user: { findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(USERS.find((user) => user.id === where.id) ?? null) },
      reviewTask: {
        count: () => Promise.resolve(isOpen() ? 1 : 0),
        findMany: () => Promise.resolve(isOpen() ? [read()] : []),
        findUnique: async ({ where }: { where: { id: string } }) => {
          const row = where.id === TASK ? read() : null;
          const gate = this.gate;
          if (gate !== null && gate.left > 0) {
            gate.left--;
            if (gate.left === 0) gate.open();
            await gate.opened;
          }
          return row;
        },
        updateMany: ({ where, data }: { where: { version?: number }; data: Row }) =>
          Promise.resolve((where.version === undefined || this.task.version === where.version) && this.task.status !== 'DONE' ? update(this.task, data) : { count: 0 }),
      },
      $queryRaw: () => Promise.resolve([]),
      claim: { findUniqueOrThrow: () => Promise.resolve({ id: CLAIM, createdAt: new Date() }) },
      validation: {
        upsert: ({ where, create }: { where: { documentId_ruleId: { documentId: string; ruleId: string } }; create: Row }) => {
          const { documentId, ruleId } = where.documentId_ruleId;
          if (documentId === DOC) {
            const rows = (this.doc.validations as Row[]).filter((row) => row.ruleId !== ruleId);
            update(this.doc, { validations: [...rows, create].sort((a, b) => String(a.ruleId).localeCompare(String(b.ruleId))) });
          }
          return Promise.resolve(create);
        },
      },
      document: {
        findMany: ({ where }: { where: { claimId?: string } }) => {
          const own = { ...(this.doc as unknown as OtherDoc), fields: this.values, corrections: this.task.corrections as unknown[] };
          return Promise.resolve((where.claimId === undefined ? this.priors : [own, this.bill, this.receipt, ...(this.extra === null ? [] : [this.extra])]).map(include));
        },
        updateMany: ({ where, data }: { where: { status: string }; data: Row }) => Promise.resolve(this.doc.status === where.status ? update(this.doc, data) : { count: 0 }),
      },
      decision: { create: ({ data }: { data: Row }) => append(this.decisions, data) },
      auditLog: { create: ({ data }: { data: Row }) => (this.failAudit ? Promise.reject(new Error('감사 로그 저장 실패')) : append(this.audits, data)) },
    };
  }

  prisma() {
    return {
      ...this.client(),
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
        const undo: (() => void)[] = [];
        try {
          return await run(this.client(undo));
        } catch (error) {
          for (const revert of undo.reverse()) revert();
          throw error;
        }
      },
    };
  }
}

describe('검수 API', () => {
  let app: INestApplication;
  let db: MemoryDb;
  let base: string;
  let posting: (claimId: string) => Promise<void>;

  beforeEach(async () => {
    db = new MemoryDb();
    posting = () => Promise.resolve();
    @Module({
      imports: [JwtModule.register({ secret: 's'.repeat(48), signOptions: { algorithm: 'HS256', expiresIn: 60 } })],
      controllers: [ReviewController],
      providers: [
        ReviewService, ClaimRevalidationService, AuditService,
        { provide: PostingTriggerService, useValue: { enqueueIfReady: (claimId: string) => posting(claimId) } },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'RULE_CLAIM_DEADLINE_YEARS' ? 3 : 1_000_000) } },
        { provide: PrismaService, useValue: db.prisma() }, { provide: APP_GUARD, useClass: AccessGuard }],
    })
    class ReviewTestModule {}
    app = await NestFactory.create(ReviewTestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = `${await app.getUrl()}/review/tasks`;
  });

  afterEach(() => app.close());

  async function call(userId: string | null, method: string, path = '', body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (userId !== null) headers.authorization = `Bearer ${await app.get(JwtService).signAsync({ sub: userId })}`;
    const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  const change = (action: string, body: unknown, userId = REVIEWER) => call(userId, 'POST', `/${TASK}/${action}`, body);

  describe('권한', () => {
    const routes: [string, string, unknown?][] = [
      ['GET', ''],
      ['GET', `/${TASK}`],
      ['POST', `/${TASK}/corrections`, { version: 0, corrections: [{ field: 'claimAmount', value: 1 }] }],
      ['POST', `/${TASK}/acknowledgements`, { version: 0, ruleId: 'R-01', violationKey: 'a'.repeat(64), note: '사유' }],
      ['POST', `/${TASK}/approve`, { version: 0 }],
      ['POST', `/${TASK}/reject`, { version: 0, note: '사유' }],
    ];

    it.each(routes)('%s %s: 로그인 없으면 401, 업로더와 관리자는 403이고 아무것도 바뀌지 않는다', async (method, path, body) => {
      expect((await call(null, method, path, body)).status).toBe(401);
      expect((await call(UPLOADER, method, path, body)).status).toBe(403);
      expect((await call(ADMIN, method, path, body)).status).toBe(403);
      expect(db.task).toMatchObject({ status: 'OPEN', version: 0 });
      expect(db.doc.status).toBe('NEEDS_REVIEW');
      expect([...db.decisions, ...db.audits]).toEqual([]);
    });
  });

  it('목록은 미결 작업의 사유와 신뢰도, version을 돌려준다', async () => {
    const { status, body } = await call(REVIEWER, 'GET', '?limit=10');
    expect(status).toBe(200);
    expect(body).toMatchObject({ total: 1, items: [{ id: TASK, reasons: ['R-01', 'LOW_CONFIDENCE'], documentConfidence: 0.5, version: 0 }] });
    expect((await call(REVIEWER, 'GET', '?limit=0')).status).toBe(400);
  });

  it('상세는 필드별 신뢰도와 규칙의 통과, 위반, 판정 불가를 구분한다', async () => {
    db.bill.fields = billOf(50_321);
    const { status, body } = await call(REVIEWER, 'GET', `/${TASK}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ threshold: 0.8, reasons: ['R-01', 'LOW_CONFIDENCE'], blockingRules: ['R-01'] });
    expect(body.fields).toContainEqual({ field: 'claimant', value: '홍길순', correctedValue: null, confidence: 0.5, source: 'pending', belowThreshold: true, formatViolation: false });
    const rules = (body.rules as Row[]).filter((rule) => ['R-01', 'R-05', 'R-09'].includes(String(rule.ruleId)));
    expect(rules.map((rule) => [rule.ruleId, rule.outcome, rule.code])).toEqual([
      ['R-01', 'VIOLATED', 'TOTAL_MISMATCH'],
      ['R-05', 'PASSED', null],
      ['R-09', 'NOT_APPLICABLE', null],
    ]);
    expect((await call(REVIEWER, 'GET', `/${uuid(999)}`)).status).toBe(404);
  });

  it('분류 실패 작업은 빈 필드로 조회되고 수정은 400', async () => {
    db.task.snapshot = null;
    db.doc.type = null;
    expect((await call(REVIEWER, 'GET', `/${TASK}`)).body).toMatchObject({ fields: [], threshold: null });
    expect((await change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 1 }] })).status).toBe(400);
  });

  it('금액을 수정하면 원본은 그대로 두고 수정값과 version만 바꾼다', async () => {
    const result = await change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 50_321 }] });
    expect(result).toMatchObject({ status: 200, body: { status: 'IN_PROGRESS', documentStatus: 'NEEDS_REVIEW', version: 1 } });
    expect(db.task).toMatchObject({ snapshot: SNAPSHOT, corrections: [{ field: 'claimAmount', value: 50_321 }], assignedTo: REVIEWER });
    expect(db.decisions).toMatchObject([{ action: 'CORRECT_FIELD', decidedBy: REVIEWER }]);
  });

  it('이 문서에 없는 필드, 형식이 틀린 이름, 날짜, 금액은 400', async () => {
    for (const correction of [{ field: 'claimant', value: ' ' }, { field: 'paidAmount', value: 1 }, { field: 'claimDate', value: '2026-02-30' }, { field: 'claimAmount', value: -1 }]) {
      expect((await change('corrections', { version: 0, corrections: [correction] })).status).toBe(400);
    }
    expect((await change('reject', { version: 0 })).status).toBe(400);
    expect(db.task.version).toBe(0);
  });

  it.each([
    ['approve', 'APPROVED', 'APPROVE'],
    ['reject', 'REJECTED', 'REJECT'],
  ])('%s 뒤에는 최신 version으로도 다시 승인, 반려, 수정할 수 없다', async (action, documentStatus, decision) => {
    expect(await change(action, { version: 0, note: '확인' })).toMatchObject({ status: 200, body: { status: 'DONE', documentStatus, version: 1 } });
    for (const [again, extra] of [['approve', {}], ['reject', { note: '사유' }], ['corrections', { corrections: [{ field: 'claimAmount', value: 1 }] }]] as const) {
      for (const version of [0, 1]) {
        expect(await change(again, { version, ...extra }, REVIEWER2)).toMatchObject({ status: 409, body: { code: 'ALREADY_DECIDED' } });
      }
    }
    expect(db.doc.status).toBe(documentStatus);
    expect(db.decisions).toMatchObject([{ action: decision, decidedBy: REVIEWER }]);
    expect((await call(REVIEWER, 'GET')).body.total).toBe(0);
  });

  it('같은 version을 읽은 동시 승인은 하나만 성공한다', async () => {
    db.holdReads(2);
    const results = await Promise.all([change('approve', { version: 0 }), change('approve', { version: 0 }, REVIEWER2)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.body.code).toBe('ALREADY_DECIDED');
    expect(db.decisions).toHaveLength(1);
    expect(db.audits).toHaveLength(1);
    expect(db.task.version).toBe(1);
  });

  it('승인을 커밋한 뒤 전기 등록을 요청하고, 등록에 실패해도 승인은 유지한다', async () => {
    const requested: string[] = [];
    posting = (claimId) => {
      requested.push(`${claimId}:${String(db.doc.status)}`);
      return Promise.reject(new Error('Redis 연결 실패'));
    };
    expect((await change('approve', { version: 0 })).status).toBe(200);
    expect(requested).toEqual([`${CLAIM}:APPROVED`]);
    expect(db.doc.status).toBe('APPROVED');
  });

  it('반려는 전기 등록을 요청하지 않는다', async () => {
    let requested = 0;
    posting = () => Promise.resolve(void requested++);
    expect((await change('reject', { version: 0, note: '사유' })).status).toBe(200);
    expect(requested).toBe(0);
  });

  it('같은 version을 읽은 동시 수정은 하나만 저장되고 나머지는 VERSION_CONFLICT', async () => {
    db.holdReads(2);
    const results = await Promise.all([
      change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 111 }] }),
      change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 222 }] }, REVIEWER2),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.body.code).toBe('VERSION_CONFLICT');
    expect(db.task.corrections).toHaveLength(1);
    expect(db.decisions).toHaveLength(1);
  });

  it('다른 검수자가 수정한 뒤 이전 version으로 승인하면 409', async () => {
    await change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 48_123 }] }, REVIEWER2);
    expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { code: 'VERSION_CONFLICT' } });
    expect(db.doc.status).toBe('NEEDS_REVIEW');
    expect((await change('approve', { version: 1 })).status).toBe(200);
  });

  it('모든 행위를 사용자 주체로 남기고 필드 값, 금액, 메모는 넣지 않는다', async () => {
    db.bill.fields = billOf(50_321);
    await call(REVIEWER, 'GET', `/${TASK}`);
    await change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 50_321 }] });
    await change('approve', { version: 1, note: '홍길순 본인 확인' });

    expect(db.audits.map((log) => log.action)).toEqual(['REVIEW_VIEWED', 'REVIEW_CORRECTED', 'REVIEW_APPROVED']);
    for (const log of db.audits) {
      expect(log).toMatchObject({ actor: REVIEWER, documentId: DOC, inputHash: FILE_HASH, model: 'mock-small', promptVersion: 'extract-v1' });
    }
    expect(db.audits[1]?.result).toEqual({ taskId: TASK, fromVersion: 0, version: 1, fields: ['claimAmount'], violatedRules: [] });
    expect(db.audits[2]?.result).toEqual({
      taskId: TASK, fromVersion: 1, version: 2, from: 'NEEDS_REVIEW', to: 'APPROVED', corrected: ['claimAmount'], violatedRules: [], acknowledgedRules: [], hasNote: true,
    });
    const logged = JSON.stringify(db.audits);
    for (const secret of ['홍길순', '48123', '50321', '2026-10-07', '본인 확인']) expect(logged).not.toContain(secret);
  });

  describe('수정 후 규칙 재판정', () => {
    const fix = (version: number, field: string, value: unknown) => change('corrections', { version, corrections: [{ field, value }] });

    it('위반이 남으면 승인을 막고, 값을 바로잡아 위반이 없어지면 승인된다', async () => {
      db.bill.fields = billOf(50_321);
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { code: 'RULE_VIOLATION', rules: ['R-01'] } });
      expect(db.task).toMatchObject({ status: 'OPEN', version: 0 });
      expect([...db.decisions, ...db.audits]).toEqual([]);

      expect(await fix(0, 'claimAmount', 50_321)).toMatchObject({ status: 200, body: { violatedRules: [], blockingRules: [] } });
      const detail = (await call(REVIEWER, 'GET', `/${TASK}`)).body;
      expect(detail.blockingRules).toEqual([]);
      expect((detail.rules as Row[]).find((rule) => rule.ruleId === 'R-01')).toMatchObject({ outcome: 'PASSED' });
      expect(detail.fields).toContainEqual(expect.objectContaining({ field: 'claimAmount', value: 48_123, correctedValue: 50_321 }));
      expect((await change('approve', { version: 1 })).status).toBe(200);
    });

    it('이름과 날짜 수정도 반영하고, 수정으로 새 위반이 생기면 막는다', async () => {
      db.receipt.fields = { ...RECEIPT, patientName: '홍길슨' };
      expect(await change('approve', { version: 0 })).toMatchObject({ body: { rules: ['R-06'] } });
      expect(await fix(0, 'claimant', '홍길슨')).toMatchObject({ body: { violatedRules: [] } });
      expect(await fix(1, 'claimDate', '2026-10-01')).toMatchObject({ body: { violatedRules: ['R-04'], blockingRules: ['R-04'] } });
      expect((await change('approve', { version: 2 })).body.code).toBe('RULE_VIOLATION');
      expect((await change('reject', { version: 2, note: '사유' })).status).toBe(200);
    });

    it('다른 서류의 수정값도 승인 시점에 반영한다', async () => {
      db.bill.corrections = [{ field: 'items', value: [{ name: '진찰료', amount: 1 }] }];
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { rules: ['R-01'] } });
    });

    it('자동 승인 한도 초과는 검수자가 승인할 수 있고 감사 로그에 남는다', async () => {
      db.values = { ...SNAPSHOT.fields, claimAmount: 1_000_001 } as ExtractedDocument;
      db.bill.fields = billOf(1_000_001);
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 200, body: { violatedRules: ['R-05'], blockingRules: [] } });
      expect(db.audits[0]?.result).toMatchObject({ violatedRules: ['R-05'] });
    });

    it('앞선 청구의 수정값으로 중복을 판정한다', async () => {
      const prior = { ...SNAPSHOT.fields, claimAmount: 1 } as ExtractedDocument;
      db.priors = [other(401, PRIOR_CLAIM, prior), other(402, PRIOR_CLAIM, billOf(48_123))];
      expect((await fix(0, 'claimDate', '2026-10-08')).body.violatedRules).toEqual([]);
      for (const doc of db.priors.slice(0, 1)) doc.corrections = [{ field: 'claimAmount', value: 48_123 }];
      expect(await change('approve', { version: 1 })).toMatchObject({ status: 409, body: { rules: ['R-03'] } });
    });

    describe('반려된 청구의 재제출', () => {
      const rejectedPriors = () => {
        const form = { ...other(401, PRIOR_CLAIM, SNAPSHOT.fields as ExtractedDocument), status: 'REJECTED', fileHash: FILE_HASH };
        return [form, { ...other(402, PRIOR_CLAIM, billOf(48_123)), status: 'APPROVED' }];
      };

      it('같은 파일과 같은 핵심 필드로 다시 내도 확인 처리 없이 승인된다', async () => {
        db.priors = rejectedPriors();
        db.doc.validations = [{ ruleId: 'R-03', passed: false, detail: { applicable: true, code: 'SAME_FILE', evidence: [], duplicateOf: [PRIOR_CLAIM] } }];
        expect((await call(REVIEWER, 'GET', `/${TASK}`)).body.blockingRules).toEqual([]);
        expect(await change('approve', { version: 0 })).toMatchObject({ status: 200, body: { violatedRules: [] } });
        expect(db.doc.validations).toContainEqual(expect.objectContaining({ ruleId: 'R-03', passed: true }));
      });

      it('앞선 청구에 아직 결정하지 않은 서류가 있으면 중복으로 본다', async () => {
        db.priors = rejectedPriors();
        for (const doc of db.priors.slice(1)) doc.status = 'NEEDS_REVIEW';
        expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { rules: ['R-03'] } });
      });

      it('반려 뒤 이미 승인된 재제출이 있으면 또 낸 청구는 중복으로 본다', async () => {
        const approved = { ...other(501, uuid(302), SNAPSHOT.fields as ExtractedDocument), status: 'APPROVED', fileHash: FILE_HASH };
        db.priors = [...rejectedPriors(), approved];
        expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { rules: ['R-03'] } });
      });
    });

    it('처리 중인 서류가 있거나 재판정 값이 없으면 승인하지 않는다', async () => {
      db.bill.status = 'EXTRACTED';
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { code: 'CLAIM_IN_PROGRESS' } });
      db.bill.status = 'AUTO_APPROVED';
      db.bill.fields = undefined;
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { code: 'REVALIDATION_UNAVAILABLE' } });
      expect(db.task).toMatchObject({ status: 'OPEN', version: 0 });
    });

    it('앞선 청구 값을 읽지 못해 기존 중복 위반이 사라져 보이면 승인하지 않는다', async () => {
      const prior = other(401, PRIOR_CLAIM, RECEIPT);
      prior.fields = undefined;
      db.priors = [prior];
      expect((await change('approve', { version: 0 })).status).toBe(200);
      Object.assign(db.task, { status: 'OPEN', version: 0 });
      db.doc.status = 'NEEDS_REVIEW';
      db.bill.duplicateOf = [PRIOR_CLAIM];
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { code: 'REVALIDATION_UNAVAILABLE' } });
    });
  });

  describe('위반 확인 처리', () => {
    const NOTE = '보상 대상 금액만 청구함';
    const ruleOf = async (ruleId: string) => ((await call(REVIEWER, 'GET', `/${TASK}`)).body.rules as Row[]).find((rule) => rule.ruleId === ruleId);
    const acknowledge = async (version: number, ruleId: string, extra: Row = {}) =>
      change('acknowledgements', { version, ruleId, violationKey: (await ruleOf(ruleId))?.violationKey, note: NOTE, ...extra });

    it('사유를 적어 확인하면 승인되고, 확인한 규칙이 남는다', async () => {
      db.bill.fields = billOf(50_321);
      expect(await ruleOf('R-01')).toMatchObject({ outcome: 'VIOLATED', acknowledged: false });
      expect(await acknowledge(0, 'R-01')).toMatchObject({ status: 200, body: { status: 'IN_PROGRESS', version: 1, violatedRules: ['R-01'], blockingRules: [] } });
      expect(await ruleOf('R-01')).toMatchObject({ outcome: 'VIOLATED', acknowledged: true });
      const detail = (await call(REVIEWER, 'GET', `/${TASK}`)).body;
      expect(detail).toMatchObject({ blockingRules: [], acknowledgements: [{ ruleId: 'R-01', note: NOTE, acknowledgedBy: REVIEWER }] });
      expect(await change('approve', { version: 1 })).toMatchObject({ status: 200, body: { violatedRules: ['R-01'], blockingRules: [] } });
      expect(db.decisions).toMatchObject([
        { action: 'ACKNOWLEDGE_VIOLATION', ruleId: 'R-01', note: NOTE, decidedBy: REVIEWER },
        { action: 'APPROVE' },
      ]);
    });

    it('감사 로그에는 규칙 ID만 남기고 사유와 값은 넣지 않는다', async () => {
      db.bill.fields = billOf(50_321);
      await acknowledge(0, 'R-01');
      await change('approve', { version: 1 });
      const [acknowledged, approved] = db.audits.filter((row) => row.action !== 'REVIEW_VIEWED');
      expect(acknowledged).toMatchObject({ actor: REVIEWER, action: 'REVIEW_ACKNOWLEDGED' });
      expect(acknowledged?.result).toEqual({ taskId: TASK, ruleId: 'R-01' });
      expect(approved?.result).toMatchObject({ violatedRules: ['R-01'], acknowledgedRules: ['R-01'] });
      for (const secret of [NOTE, '50321', '48123', '홍길순']) expect(JSON.stringify(db.audits)).not.toContain(secret);
    });

    const violate: Record<string, () => void> = {
      'R-01': () => (db.bill.fields = billOf(50_321)),
      'R-03': () => (db.priors = [{ ...other(401, PRIOR_CLAIM, SNAPSHOT.fields as ExtractedDocument), fileHash: FILE_HASH }]),
      'R-04': () => {
        db.bill.fields = { ...billOf(48_123), treatmentDate: '2020-01-02' } as ExtractedDocument;
        db.receipt.fields = { ...RECEIPT, treatmentDate: '2020-01-02' };
      },
      'R-06': () => (db.receipt.fields = { ...RECEIPT, patientName: '홍아이' } as ExtractedDocument),
      'R-09': () => (db.extra = other(203, CLAIM, { type: 'BANK_COPY', accountHolder: '다른이름', maskedAccountNumber: '***-***-1234' })),
    };
    it.each(Object.keys(violate))('%s: 확인 전에는 막히고 확인하면 승인된다', async (ruleId) => {
      violate[ruleId]?.();
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { rules: [ruleId] } });
      expect((await acknowledge(0, ruleId)).status).toBe(200);
      expect((await change('approve', { version: 1 })).status).toBe(200);
    });

    // 청구서에는 기록되지 않는 규칙이라 세부내역서 작업으로 확인
    it.each([['R-07', { hospital: '의료법인 온울' }], ['R-08', { treatmentDate: '2026-10-06' }]])('%s: 확인하면 승인된다', async (ruleId, change1) => {
      Object.assign(db.doc, { type: 'ITEMIZED_BILL' });
      db.values = { ...billOf(48_123), ...change1 };
      Object.assign(db.bill, { type: 'CLAIM_FORM', fields: SNAPSHOT.fields });
      expect(await change('approve', { version: 0 })).toMatchObject({ status: 409, body: { rules: [ruleId] } });
      expect((await acknowledge(0, ruleId)).status).toBe(200);
      expect((await change('approve', { version: 1 })).status).toBe(200);
    });

    it('한 규칙을 확인해도 다른 위반은 계속 막는다', async () => {
      violate['R-01']?.();
      violate['R-06']?.();
      await acknowledge(0, 'R-01');
      expect(await change('approve', { version: 1 })).toMatchObject({ status: 409, body: { code: 'RULE_VIOLATION', rules: ['R-06'] } });
    });

    it('확인 처리로 불완전한 서류의 승인 차단은 풀리지 않는다', async () => {
      violate['R-06']?.();
      db.bill.fields = { ...billOf(48_123), total: null } as ExtractedDocument;
      await acknowledge(0, 'R-06');
      expect(await change('approve', { version: 1 })).toMatchObject({ status: 409, body: { code: 'INCOMPLETE_DOCUMENTS' } });
    });

    it.each([
      ['사유 없음', { note: undefined }], ['빈 사유', { note: '   ' }],
      ['R-02', { ruleId: 'R-02' }], ['R-05', { ruleId: 'R-05' }], ['없는 규칙', { ruleId: 'R-99' }], ['키 형식', { violationKey: 'x' }],
    ])('%s 요청은 400이고 아무것도 바뀌지 않는다', async (_name, extra) => {
      violate['R-01']?.();
      expect((await acknowledge(0, 'R-01', extra)).status).toBe(400);
      expect(db.task).toMatchObject({ status: 'OPEN', version: 0, acknowledgements: [] });
      expect(db.decisions).toEqual([]);
    });

    it('위반이 아닌 규칙과 본 뒤에 내용이 바뀐 위반은 409', async () => {
      expect(await acknowledge(0, 'R-01', { violationKey: 'a'.repeat(64) })).toMatchObject({ status: 409, body: { code: 'RULE_NOT_VIOLATED' } });
      violate['R-01']?.();
      const violationKey = (await ruleOf('R-01'))?.violationKey;
      db.bill.fields = billOf(99_999);
      expect(await acknowledge(0, 'R-01', { violationKey })).toMatchObject({ status: 409, body: { code: 'VIOLATION_CHANGED' } });
      expect(db.task).toMatchObject({ status: 'OPEN', version: 0, acknowledgements: [] });
    });

    it('이전 version이면 409, 끝난 작업이면 ALREADY_DECIDED', async () => {
      violate['R-01']?.();
      expect((await acknowledge(5, 'R-01')).body.code).toBe('VERSION_CONFLICT');
      const violationKey = (await ruleOf('R-01'))?.violationKey;
      await change('reject', { version: 0, note: '사유' });
      expect((await acknowledge(1, 'R-01', { violationKey })).body.code).toBe('ALREADY_DECIDED');
    });

    it('위반과 무관한 값을 고쳐도 확인 처리는 무효가 되고, 다시 확인해야 승인된다', async () => {
      violate['R-01']?.();
      await acknowledge(0, 'R-01');
      const corrected = await change('corrections', { version: 1, corrections: [{ field: 'claimDate', value: '2026-10-08' }] });
      expect(corrected).toMatchObject({ status: 200, body: { blockingRules: ['R-01'] } });
      expect(db.task.acknowledgements).toEqual([]);
      expect(await change('approve', { version: 2 })).toMatchObject({ status: 409, body: { rules: ['R-01'] } });
      expect((await acknowledge(2, 'R-01')).status).toBe(200);
      expect((await change('approve', { version: 3 })).status).toBe(200);
    });

    it('확인한 뒤 앞선 청구 때문에 위반 내용이 바뀌면 다시 막는다', async () => {
      violate['R-03']?.();
      await acknowledge(0, 'R-03');
      db.priors.push({ ...other(501, uuid(302), SNAPSHOT.fields as ExtractedDocument), fileHash: FILE_HASH });
      expect(await change('approve', { version: 1 })).toMatchObject({ status: 409, body: { rules: ['R-03'] } });
    });
  });

  describe('불완전한 서류가 있는 청구의 승인 차단', () => {
    const expectBlocked = async (version: number, documents: unknown[]) => {
      const before = { task: { ...db.task }, decisions: db.decisions.length };
      expect(await change('approve', { version })).toMatchObject({ status: 409, body: { code: 'INCOMPLETE_DOCUMENTS', documents } });
      expect(db.task).toEqual(before.task);
      expect(db.doc.status).toBe('NEEDS_REVIEW');
      expect(db.decisions).toHaveLength(before.decisions);
    };

    it('분류 실패 문서는 승인할 수 없다', async () => {
      db.doc.type = null;
      db.task.snapshot = null;
      await expectBlocked(0, [{ documentId: DOC, reason: 'UNCLASSIFIED', fields: [] }]);
      expect((await change('reject', { version: 0, note: '다시 제출 필요' })).status).toBe(200);
    });

    it('같은 청구에 분류 실패 문서가 있으면 다른 서류도 승인할 수 없다', async () => {
      db.extra = { ...other(203, CLAIM, RECEIPT), type: null, status: 'NEEDS_REVIEW', fields: undefined };
      await expectBlocked(0, [{ documentId: uuid(203), reason: 'UNCLASSIFIED', fields: [] }]);
    });

    it('빈 값이 있으면 막고, 검수자가 채우면 승인된다', async () => {
      db.values = { ...SNAPSHOT.fields, claimAmount: null } as ExtractedDocument;
      await expectBlocked(0, [{ documentId: DOC, reason: 'MISSING_FIELDS', fields: ['claimAmount'] }]);
      expect((await change('corrections', { version: 0, corrections: [{ field: 'claimAmount', value: 48_123 }] })).status).toBe(200);
      expect((await change('approve', { version: 1 })).status).toBe(200);
    });

    it('다른 서류의 항목 안 빈 금액과 값이 전혀 없는 서류도 막는다', async () => {
      db.bill.fields = { type: 'ITEMIZED_BILL', hospital: '온울내과의원', treatmentDate: '2026-10-07', items: [{ name: '진찰료', amount: null }], total: 48_123 };
      db.receipt.fields = null;
      await expectBlocked(0, [
        { documentId: db.bill.id, reason: 'MISSING_FIELDS', fields: ['items'] },
        { documentId: db.receipt.id, reason: 'MISSING_FIELDS', fields: ['hospital', 'treatmentDate', 'patientName', 'paidAmount'] },
      ]);
    });
  });

  it('감사 로그를 남기지 못하면 승인도 되돌린다', async () => {
    db.failAudit = true;
    expect((await change('approve', { version: 0 })).status).toBe(500);
    expect(db.task).toMatchObject({ status: 'OPEN', version: 0 });
    expect(db.doc.status).toBe('NEEDS_REVIEW');
    expect(db.decisions).toEqual([]);
  });
});
