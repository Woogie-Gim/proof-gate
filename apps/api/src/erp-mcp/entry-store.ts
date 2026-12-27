import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ErpEntry, erpEntrySchema, type PostEntryInput, type PostEntryResult } from '@proofgate/schema';

// 같은 키의 다른 내용이거나 같은 청구의 다른 키
export class EntryConflictError extends Error {}

const COLUMNS = `
  entry_id AS entryId, idempotency_key AS idempotencyKey, claim_id AS claimId, claim_date AS claimDate, amount,
  account_holder AS accountHolder, masked_account_number AS maskedAccountNumber, posted_at AS postedAt`;

const COMPARED = ['claimId', 'claimDate', 'amount', 'accountHolder', 'maskedAccountNumber'] as const satisfies readonly (keyof PostEntryInput)[];

// 모의 ERP 전기 내역, 재시작 뒤에도 멱등 키가 남도록 SQLite 파일에 저장 (SPEC 7.12)
export class EntryStore {
  private readonly db: DatabaseSync;

  // path가 :memory:면 메모리에만 저장
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        entry_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        claim_id TEXT NOT NULL UNIQUE,
        claim_date TEXT NOT NULL,
        amount INTEGER NOT NULL,
        account_holder TEXT NOT NULL,
        masked_account_number TEXT,
        posted_at TEXT NOT NULL
      ) STRICT`);
  }

  // 유니크 제약으로 한 번만 저장, 이미 있으면 내용을 비교해 기존 내역을 돌려줌
  post(input: PostEntryInput): PostEntryResult {
    const { changes } = this.db
      .prepare(`INSERT INTO entries (entry_id, idempotency_key, claim_id, claim_date, amount, account_holder, masked_account_number, posted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(randomUUID(), input.idempotencyKey, input.claimId, input.claimDate, input.amount, input.accountHolder, input.maskedAccountNumber, new Date().toISOString());
    const entry = this.find(input.idempotencyKey);
    if (entry === null || COMPARED.some((key) => entry[key] !== input[key])) {
      throw new EntryConflictError('멱등 키 충돌');
    }
    return { entryId: entry.entryId, postedAt: entry.postedAt, duplicate: Number(changes) === 0 };
  }

  find(idempotencyKey: string): ErpEntry | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM entries WHERE idempotency_key = ?`).get(idempotencyKey);
    return row === undefined ? null : erpEntrySchema.parse({ ...row });
  }

  count(): number {
    return Number(this.db.prepare('SELECT count(*) AS n FROM entries').get()?.n ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
