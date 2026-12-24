import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntry, AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { contentKey } from './content-key';
import { StepRunnerService } from './step-runner.service';

interface StepRow {
  id: string;
  documentId: string;
  step: string;
  contentHash: string | null;
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  attempts: number;
  startedAt: Date;
  result: unknown;
}

// pipeline_steps 메모리 구현, StepRunnerService가 쓰는 조회와 갱신만
class MemorySteps {
  readonly rows: StepRow[] = [];

  findUnique({ where }: { where: { contentHash_step?: { contentHash: string; step: string }; documentId_step?: { documentId: string; step: string } } }) {
    const row = this.rows.find((r) =>
      where.contentHash_step !== undefined
        ? r.contentHash === where.contentHash_step.contentHash && r.step === where.contentHash_step.step
        : r.documentId === where.documentId_step?.documentId && r.step === where.documentId_step.step,
    );
    return Promise.resolve(row ?? null);
  }

  findUniqueOrThrow({ where }: { where: { id: string } }) {
    const row = this.rows.find((r) => r.id === where.id);
    return row === undefined ? Promise.reject(new Error('없음')) : Promise.resolve(row);
  }

  create({ data }: { data: { documentId: string; step: string; contentHash: string | null } }) {
    const row: StepRow = { id: `row-${this.rows.length + 1}`, ...data, status: 'RUNNING', attempts: 1, startedAt: new Date(), result: null };
    this.rows.push(row);
    return Promise.resolve(row);
  }

  update({ where, data }: { where: { id: string }; data: Partial<StepRow> }) {
    const row = this.rows.find((r) => r.id === where.id);
    if (row !== undefined) Object.assign(row, data);
    return Promise.resolve(row);
  }

  updateMany() {
    return Promise.resolve({ count: 0 });
  }
}

function setup() {
  const steps = new MemorySteps();
  const audits: AuditEntry[] = [];
  const prisma = { pipelineStep: steps } as unknown as PrismaService;
  const audit = { log: (entry: AuditEntry) => Promise.resolve(void audits.push(entry)) } as unknown as AuditService;
  return { steps, audits, runner: new StepRunnerService(prisma, audit) };
}

const FILE_HASH = 'a'.repeat(64);
const EXTRACT_KEY = contentKey('EXTRACT', FILE_HASH, { model: 'claude-haiku-5-5', promptVersion: 'extract-v1' }) ?? '';
const OPUS = { model: 'claude-opus-5-5', promptVersion: 'judge-v1', upstreamKey: EXTRACT_KEY };
const resultSchema = z.object({ judgments: z.array(z.object({ field: z.string(), value: z.string() })) });

describe('StepRunnerService JUDGE 캐시', () => {
  it('같은 추출 결과의 판정은 다시 호출하지 않고 저장된 결과를 재사용한다', async () => {
    const { steps, audits, runner } = setup();
    let calls = 0;
    const execute = () => {
      calls++;
      return Promise.resolve({ judgments: [{ field: 'hospital', value: '온울내과의원' }] });
    };

    const first = await runner.run({ documentId: 'doc-1', fileHash: FILE_HASH }, 'JUDGE', resultSchema, execute, OPUS);
    // 같은 파일을 다른 문서로 다시 올린 경우
    const second = await runner.run({ documentId: 'doc-2', fileHash: FILE_HASH }, 'JUDGE', resultSchema, execute, OPUS);

    expect(calls).toBe(1);
    expect(first.reused).toBe(false);
    expect(second).toEqual({ result: first.result, reused: true });
    expect(steps.rows).toHaveLength(1);
    expect(steps.rows[0]?.contentHash).toBe(contentKey('JUDGE', FILE_HASH, OPUS));
    expect(audits.at(-1)).toMatchObject({ action: 'STEP_REUSED', inputHash: FILE_HASH, model: 'claude-opus-5-5', promptVersion: 'judge-v1' });
    expect(audits.every((entry) => !('upstreamKey' in entry))).toBe(true);
    expect(audits.map((entry) => entry.action)).toContain('STEP_SUCCEEDED');
    expect(JSON.stringify(audits)).not.toContain('온울내과의원');
  });

  it('판정 모델이나 프롬프트 버전이 바뀌면 다시 호출한다', async () => {
    const { runner } = setup();
    let calls = 0;
    const execute = () => {
      calls++;
      return Promise.resolve({ judgments: [] });
    };
    await runner.run({ documentId: 'doc-1', fileHash: FILE_HASH }, 'JUDGE', resultSchema, execute, OPUS);
    await runner.run({ documentId: 'doc-1', fileHash: FILE_HASH }, 'JUDGE', resultSchema, execute, { ...OPUS, model: 'claude-sonnet-5-5' });
    await runner.run({ documentId: 'doc-1', fileHash: FILE_HASH }, 'JUDGE', resultSchema, execute, { ...OPUS, promptVersion: 'judge-v2' });
    expect(calls).toBe(3);
  });
});
