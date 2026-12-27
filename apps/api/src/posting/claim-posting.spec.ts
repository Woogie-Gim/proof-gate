import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ExtractedDocument } from '@proofgate/schema';
import { UnrecoverableError } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../audit/audit.service';
import { EntryStore } from '../erp-mcp/entry-store';
import { createErpHttpServer } from '../erp-mcp/server';
import { type Document, Prisma } from '../generated/prisma/client';
import type { DocumentStatus } from '../generated/prisma/enums';
import { StepBusyError, StepRunnerService } from '../pipeline/step-runner.service';
import { STALE_RUNNING_MS } from '../pipeline/step-policy';
import type { PrismaService } from '../prisma/prisma.service';
import type { PipelineQueueService } from '../queue/pipeline-queue.service';
import type { Correction } from '../review/corrections';
import { ClaimPostingService } from './claim-posting.service';
import { ErpClient } from './erp-client';
import { buildPostEntry, postingDocumentOf, postingKeyOf } from './posting-policy';
import { PostingSweeperService } from './posting-sweeper.service';
import { PostingTriggerService } from './posting-trigger.service';

const uuid = (n: number) => `019b0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CLAIM = uuid(1);
const FORM = uuid(11);

const VALUES: ExtractedDocument[] = [
  { type: 'CLAIM_FORM', claimant: '홍길순', claimDate: '2026-10-07', claimAmount: 48_123, accountHolder: '홍길순' },
  { type: 'ITEMIZED_BILL', hospital: '온울내과의원', treatmentDate: '2026-10-01', items: [{ name: '진찰료', amount: 48_123 }], total: 48_123 },
  { type: 'RECEIPT', hospital: '온울내과의원', treatmentDate: '2026-10-01', patientName: '홍길순', paidAmount: 48_123 },
  { type: 'BANK_COPY', accountHolder: '홍길순', maskedAccountNumber: '110-****-***123' },
];

interface DocRow { id: string; claimId: string; type: string; status: DocumentStatus; fileHash: string; pipelineSteps: { result: unknown }[]; reviewTasks: { corrections: Correction[] }[] }
interface StepRow { id: string; documentId: string; step: string; status: string; attempts: number; startedAt: Date; result?: unknown; error?: string | null }

// 전기 서비스와 단계 실행기가 쓰는 Prisma 호출만 구현한 메모리 DB
class MemoryDb {
  readonly docs: DocRow[] = VALUES.map((fields, index) => ({
    id: uuid(11 + index), claimId: CLAIM, type: fields.type, status: 'AUTO_APPROVED', fileHash: String(index).repeat(64), pipelineSteps: [{ result: { fields } }], reviewTasks: [],
  }));
  readonly steps: StepRow[] = [];
  readonly audits: { action: string; documentId: string; result: unknown }[] = [];
  // 단계 결과 저장이나 상태 갱신 직전에 프로세스가 죽은 상황
  failStepSave = false;
  failTransaction = false;

  prisma(): PrismaService {
    const matches = (doc: DocRow, status?: { in: string[] }) => status === undefined || status.in.includes(doc.status);
    const client = {
      pipelineStep: {
        findUnique: ({ where }: { where: { documentId_step: { documentId: string; step: string } } }) => {
          const row = this.steps.find((step) => step.documentId === where.documentId_step.documentId && step.step === where.documentId_step.step);
          return Promise.resolve(row === undefined ? null : { ...row });
        },
        findUniqueOrThrow: ({ where }: { where: { id: string } }) => Promise.resolve({ ...this.steps.find((step) => step.id === where.id) }),
        create: ({ data }: { data: { documentId: string; step: string } }) => {
          if (this.steps.some((step) => step.documentId === data.documentId && step.step === data.step)) {
            return Promise.reject(new Prisma.PrismaClientKnownRequestError('중복', { code: 'P2002', clientVersion: 'test' }));
          }
          const row: StepRow = { id: `step-${this.steps.length + 1}`, ...data, status: 'RUNNING', attempts: 1, startedAt: new Date() };
          this.steps.push(row);
          return Promise.resolve({ ...row });
        },
        update: ({ where, data }: { where: { id: string }; data: Partial<StepRow> }) => {
          if (this.failStepSave) return Promise.reject(new Error('프로세스 중단'));
          return Promise.resolve(Object.assign(this.steps.find((step) => step.id === where.id) ?? {}, data));
        },
        updateMany: ({ where, data }: { where: { id: string; status: string; startedAt: Date }; data: { startedAt: Date } }) => {
          const row = this.steps.find((step) => step.id === where.id && step.status === where.status && step.startedAt.getTime() === where.startedAt.getTime());
          if (row === undefined) return Promise.resolve({ count: 0 });
          Object.assign(row, { status: 'RUNNING', attempts: row.attempts + 1, startedAt: data.startedAt, error: null });
          return Promise.resolve({ count: 1 });
        },
      },
      document: {
        findMany: ({ where }: { where: { status?: { in: string[] } } }) => Promise.resolve(this.docs.filter((doc) => matches(doc, where.status)).map((doc) => ({ ...doc }))),
        updateMany: ({ where, data }: { where: { id: { in: string[] }; status: { in: string[] } }; data: { status: DocumentStatus } }) => {
          const rows = this.docs.filter((doc) => where.id.in.includes(doc.id) && matches(doc, where.status));
          for (const row of rows) row.status = data.status;
          return Promise.resolve({ count: rows.length });
        },
      },
      auditLog: { create: ({ data }: { data: MemoryDb['audits'][number] }) => Promise.resolve(void this.audits.push(data)) },
      $queryRaw: () => Promise.resolve([]),
    };
    return {
      ...client,
      $transaction: (run: (tx: unknown) => Promise<unknown>) => (this.failTransaction ? Promise.reject(new Error('프로세스 중단')) : run(client)),
    } as unknown as PrismaService;
  }

  statuses(): string[] {
    return this.docs.map((doc) => doc.status);
  }
}

describe('청구 전기', () => {
  let store: EntryStore;
  let server: Server;
  let url: string;
  let db: MemoryDb;
  let queued: string[];

  beforeEach(async () => {
    store = new EntryStore(':memory:');
    server = createErpHttpServer(store, () => undefined);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    db = new MemoryDb();
    queued = [];
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
  });

  const queue = { enqueue: (id: string, step: string) => Promise.resolve(void queued.push(`${id}_${step}`)) } as unknown as PipelineQueueService;

  function triggerOf(erpUrl: string | undefined): PostingTriggerService {
    return new PostingTriggerService(db.prisma(), queue, { get: () => erpUrl } as never);
  }

  function serviceOf(erpUrl: string | undefined = url): ClaimPostingService {
    const prisma = db.prisma();
    const audit = new AuditService(prisma);
    return new ClaimPostingService(prisma, new StepRunnerService(prisma, audit), audit, new ErpClient(erpUrl ?? '', 2_000), triggerOf(erpUrl));
  }

  const post = (erpUrl?: string) => serviceOf(erpUrl).post(db.docs[0] as unknown as Document);

  it('모든 서류가 승인되면 한 번 전기하고 전 문서를 POSTED로 옮긴다', async () => {
    await post();
    expect(db.statuses()).toEqual(['POSTED', 'POSTED', 'POSTED', 'POSTED']);
    expect(store.find(postingKeyOf(CLAIM))).toMatchObject({ claimId: CLAIM, amount: 48_123, maskedAccountNumber: '110-****-***123' });
    expect(db.steps).toMatchObject([{ documentId: FORM, step: 'POST', status: 'SUCCEEDED', attempts: 1 }]);
  });

  it('검수자가 고친 값으로 전기한다', async () => {
    const form = db.docs[0];
    form.status = 'APPROVED';
    form.reviewTasks = [{ corrections: [{ field: 'claimAmount', value: 50_321 }, { field: 'accountHolder', value: '홍길순(개명)' }] }];
    await post();
    expect(store.find(postingKeyOf(CLAIM))).toMatchObject({ amount: 50_321, accountHolder: '홍길순(개명)' });
  });

  it('다시 실행해도 저장된 결과를 재사용하고 전기는 1건이다', async () => {
    await post();
    await post();
    expect(store.count()).toBe(1);
    expect(db.steps[0]?.attempts).toBe(1);
    expect(db.audits.filter((log) => log.action === 'STATUS_CHANGED')).toHaveLength(4);
  });

  it('동시에 실행하면 하나만 전기하고 나머지는 물러난다', async () => {
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => post()));
    expect(results.filter((result) => result.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(StepBusyError);
    expect(store.count()).toBe(1);
    expect(db.steps).toHaveLength(1);
    expect(db.statuses()).toEqual(['POSTED', 'POSTED', 'POSTED', 'POSTED']);
  });

  it.each(['REJECTED', 'NEEDS_REVIEW', 'VALIDATED'] as const)('%s 서류가 하나라도 있으면 전기하지 않는다', async (status) => {
    (db.docs[2]).status = status;
    await triggerOf(url).enqueueIfReady(CLAIM);
    await post();
    expect(queued).toEqual([]);
    expect(store.count()).toBe(0);
    expect(db.steps).toEqual([]);
    expect(db.statuses()).toEqual(['AUTO_APPROVED', 'AUTO_APPROVED', status, 'AUTO_APPROVED']);
  });

  it('ERP 장애면 승인 상태와 사유를 남기고, 복구 뒤 재시도로 전기한다', async () => {
    const down = 'http://127.0.0.1:1/mcp';
    for (let attempt = 0; attempt < 3; attempt++) await expect(post(down)).rejects.toThrow('ERP_UNAVAILABLE');
    expect(db.statuses()).toEqual(['AUTO_APPROVED', 'AUTO_APPROVED', 'AUTO_APPROVED', 'AUTO_APPROVED']);
    expect(db.steps).toMatchObject([{ status: 'FAILED', error: 'ERP_UNAVAILABLE', attempts: 3 }]);
    await post();
    expect(store.count()).toBe(1);
    expect(db.statuses()[0]).toBe('POSTED');
  });

  it('ERP 성공 뒤 결과 저장 전에 죽어도 재시도가 중복 전기를 만들지 않는다', async () => {
    db.failStepSave = true;
    await expect(post()).rejects.toThrow('프로세스 중단');
    expect(store.count()).toBe(1);
    expect(db.steps[0]?.status).toBe('RUNNING');
    expect(db.statuses()[0]).toBe('AUTO_APPROVED');

    db.failStepSave = false;
    await expect(post()).rejects.toBeInstanceOf(StepBusyError);
    (db.steps[0]).startedAt = new Date(Date.now() - STALE_RUNNING_MS);
    await post();
    expect(store.count()).toBe(1);
    expect(db.steps[0]).toMatchObject({ status: 'SUCCEEDED', attempts: 2, result: { duplicate: true } });
    expect(db.statuses()).toEqual(['POSTED', 'POSTED', 'POSTED', 'POSTED']);
  });

  it('결과 저장 뒤 상태 갱신 전에 죽으면 ERP를 다시 부르지 않고 상태만 옮긴다', async () => {
    db.failTransaction = true;
    await expect(post()).rejects.toThrow('프로세스 중단');
    expect(db.statuses()[0]).toBe('AUTO_APPROVED');
    db.failTransaction = false;
    // ERP가 꺼져 있어도 저장된 결과로 완료
    await post('http://127.0.0.1:1/mcp');
    expect(store.count()).toBe(1);
    expect(db.statuses()[0]).toBe('POSTED');
  });

  it('ERP에 같은 키의 다른 내용이 있거나 저장된 값이 없으면 큐 재시도 없이 실패한다', async () => {
    const entry = buildPostEntry(CLAIM, VALUES);
    if (entry === null) throw new Error('전기 값 없음');
    store.post({ ...entry, amount: 1 });
    const conflict = await post().catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(UnrecoverableError);
    expect(db.steps[0]?.error).toBe('ERP_CONFLICT');

    (db.docs[3]).pipelineSteps = [];
    await expect(post()).rejects.toThrow('POST_VALUES_UNAVAILABLE');
    expect(db.statuses()[0]).toBe('AUTO_APPROVED');
  });

  it('감사 로그에는 ID와 결과만 남긴다', async () => {
    await expect(post('http://127.0.0.1:1/mcp')).rejects.toThrow();
    await post();
    const summary = db.audits.find((log) => log.action === 'STEP_SUCCEEDED')?.result as { summary: object };
    expect(Object.keys(summary.summary).sort()).toEqual(['claimId', 'duplicate', 'entryId']);
    expect(JSON.stringify(db.audits)).not.toMatch(/홍길순|온울내과|48123|110-|2026-10-07/);
  });

  it('ERP 주소가 없으면 등록도 전기도 하지 않는다', async () => {
    const trigger = triggerOf(undefined);
    await trigger.enqueueIfReady(CLAIM);
    await new ClaimPostingService(db.prisma(), null as never, null as never, null as never, trigger).post(db.docs[0] as unknown as Document);
    expect(queued).toEqual([]);
    expect(db.statuses()[0]).toBe('AUTO_APPROVED');
  });

  it('승인이 끝난 청구는 청구서 문서로 POST 잡을 등록한다', async () => {
    (db.docs[1]).status = 'APPROVED';
    await triggerOf(url).enqueueIfReady(CLAIM);
    expect(queued).toEqual([`${FORM}_POST`]);
  });
});

describe('전기 조건과 값', () => {
  it('청구서가 정확히 1건이어야 한다', () => {
    const doc = (id: string, type: string | null) => ({ id, type, status: 'APPROVED' as const });
    expect(postingDocumentOf([doc('a', 'CLAIM_FORM'), doc('b', 'RECEIPT')])?.id).toBe('a');
    expect(postingDocumentOf([doc('a', 'CLAIM_FORM'), doc('b', 'CLAIM_FORM')])).toBeNull();
    expect(postingDocumentOf([doc('b', 'RECEIPT')])).toBeNull();
    expect(postingDocumentOf([])).toBeNull();
  });

  it('통장 사본이 없으면 계좌번호는 null, 값을 모르는 서류가 있으면 만들지 않는다', () => {
    expect(buildPostEntry(CLAIM, VALUES.slice(0, 3))).toMatchObject({ maskedAccountNumber: null, amount: 48_123 });
    expect(buildPostEntry(CLAIM, [...VALUES.slice(0, 3), null])).toBeNull();
    expect(buildPostEntry(CLAIM, [...VALUES.slice(0, 3), { type: 'BANK_COPY', accountHolder: '홍길순', maskedAccountNumber: null }])).toBeNull();
  });
});

describe('누락 복구', () => {
  it('등록이 빠진 청구와 멈춘 청구만 다시 등록하고 실행 중인 청구는 둔다', async () => {
    const now = new Date('2026-12-27T00:00:00Z');
    const claim = (id: string, pipelineSteps: { status: string; startedAt: Date }[]) => ({ documents: [{ id, type: 'CLAIM_FORM', status: 'APPROVED', pipelineSteps }] });
    const claims = [
      claim('missing', []),
      claim('running', [{ status: 'RUNNING', startedAt: now }]),
      claim('stalled', [{ status: 'RUNNING', startedAt: new Date(now.getTime() - STALE_RUNNING_MS) }]),
      claim('unmarked', [{ status: 'SUCCEEDED', startedAt: now }]),
    ];
    const requeued: string[] = [];
    const sweeper = new PostingSweeperService(
      { claim: { findMany: () => Promise.resolve(claims) } } as unknown as PrismaService,
      { requeue: (id: string) => Promise.resolve(void requeued.push(id)) } as unknown as PipelineQueueService,
      { enabled: true } as PostingTriggerService,
    );
    expect(await sweeper.sweep(now)).toBe(3);
    expect(requeued).toEqual(['missing', 'stalled', 'unmarked']);
  });
});
