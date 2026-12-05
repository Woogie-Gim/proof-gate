import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';

// DB 연결과 스키마 제약 확인 스크립트, 검증용 데이터는 모두 롤백

config({ path: ['../../.env', '.env'], quiet: true });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL 필요');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
const HASH = 'a'.repeat(64);

// 기대한 위반이 없을 때 트랜잭션을 되돌리기 위한 오류
class UnexpectedSuccess extends Error {}

type Tx = Prisma.TransactionClient;

// 같은 claim에 같은 file_hash 문서 2건 생성
async function seedPair(tx: Tx) {
  const claim = await tx.claim.create({ data: {} });
  const a = await tx.document.create({ data: { claimId: claim.id, fileHash: HASH, s3Key: 'db-check/a' } });
  const b = await tx.document.create({ data: { claimId: claim.id, fileHash: HASH, s3Key: 'db-check/b' } });
  return { a, b };
}

// arm() 이후의 쿼리에서 유니크 위반(P2002)이 나야 통과, 어느 경우든 롤백
async function expectUniqueViolation(label: string, run: (tx: Tx, arm: () => void) => Promise<unknown>) {
  let armed = false;
  try {
    await prisma.$transaction(async (tx) => {
      await run(tx, () => {
        armed = true;
      });
      throw new UnexpectedSuccess(label);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      if (!armed) {
        throw new Error(`실패  ${label}: 허용되어야 할 쿼리에서 유니크 위반`, { cause: error });
      }
      console.log(`통과  ${label} -> P2002`);
      return;
    }
    if (error instanceof UnexpectedSuccess) {
      throw new Error(`실패  ${label}: 유니크 위반이 발생하지 않음`, { cause: error });
    }
    throw error;
  }
}

async function main() {
  const [ping] = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok`;
  console.log(`통과  SELECT 1 -> ${ping?.ok}`);

  console.table({
    users: await prisma.user.count(),
    claims: await prisma.claim.count(),
    documents: await prisma.document.count(),
    pipeline_steps: await prisma.pipelineStep.count(),
    extractions: await prisma.extraction.count(),
    validations: await prisma.validation.count(),
    review_tasks: await prisma.reviewTask.count(),
    decisions: await prisma.decision.count(),
    audit_logs: await prisma.auditLog.count(),
    settings: await prisma.setting.count(),
    eval_runs: await prisma.evalRun.count(),
  });

  // 같은 해시 문서 2건과 문서 단계(content_hash NULL) 공존은 허용, 내용 단계 재실행은 차단
  await expectUniqueViolation('(content_hash, step) 내용 단계 중복', async (tx, arm) => {
    const { a, b } = await seedPair(tx);
    await tx.pipelineStep.create({ data: { documentId: a.id, step: 'VALIDATE' } });
    await tx.pipelineStep.create({ data: { documentId: b.id, step: 'VALIDATE' } });
    await tx.pipelineStep.create({ data: { documentId: a.id, step: 'MASK', contentHash: HASH } });
    arm();
    await tx.pipelineStep.create({ data: { documentId: b.id, step: 'MASK', contentHash: HASH } });
  });

  await expectUniqueViolation('(document_id, step) 문서 단계 중복', async (tx, arm) => {
    const { a } = await seedPair(tx);
    await tx.pipelineStep.create({ data: { documentId: a.id, step: 'ROUTE' } });
    arm();
    await tx.pipelineStep.create({ data: { documentId: a.id, step: 'ROUTE' } });
  });
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
