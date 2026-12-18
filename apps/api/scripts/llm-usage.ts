import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { calibratedOutputTokens, outputTokenStats } from '../src/llm/cost';
import { monthStartUtc } from '../src/llm/llm-call-ledger';
import { PrismaClient } from '../src/generated/prisma/client';

// llm_calls 읽기 전용 집계: 이번 달 누적 비용, 모델과 단계별 출력 토큰 분포와 추정용 보정값 (SPEC 7.4 비용 추정 보정)
// 예: pnpm --filter api llm:usage

config({ path: ['../../.env', '.env'], quiet: true });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL 필요');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

async function main(): Promise<void> {
  const now = new Date();
  const calls = await prisma.llmCall.findMany({
    where: { createdAt: { gte: monthStartUtc(now) } },
    select: { model: true, step: true, outputTokens: true, costUsd: true, success: true },
  });
  const total = calls.reduce((sum, call) => sum + Number(call.costUsd.toString()), 0);
  const cap = Number(process.env.LLM_MONTHLY_BUDGET_USD ?? '5');
  console.log(`이번 달(UTC ${monthStartUtc(now).toISOString().slice(0, 7)}) 호출 ${calls.length}건, 누적 $${total.toFixed(6)}, 월 상한 LLM_MONTHLY_BUDGET_USD $${cap.toFixed(2)}, 잔여 $${(cap - total).toFixed(6)}`);

  const groups = new Map<string, typeof calls>();
  for (const call of calls) {
    const key = `${call.model} ${call.step}`;
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  // 보정값은 성공 호출의 출력 토큰으로만 계산, 실패 시도는 응답이 없거나 형식 위반이라 분포를 흐림
  console.table(
    Object.fromEntries(
      [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => {
        const outputs = rows.filter((row) => row.success).map((row) => row.outputTokens);
        const stats = outputTokenStats(outputs);
        return [
          key,
          {
            호출: rows.length,
            실패: rows.length - outputs.length,
            평균: stats.mean,
            p50: stats.p50,
            p95: stats.p95,
            p99: stats.p99,
            최대: stats.max,
            보정값: calibratedOutputTokens(outputs),
            비용: `$${rows.reduce((sum, row) => sum + Number(row.costUsd.toString()), 0).toFixed(6)}`,
          },
        ];
      }),
    ),
  );
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
