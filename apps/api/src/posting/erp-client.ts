import { Client, ProtocolError, ProtocolErrorCode, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  ERP_GET_ENTRY,
  ERP_POST_ENTRY,
  type ErpEntry,
  erpToolErrorSchema,
  getEntryResultSchema,
  type PostEntryInput,
  postEntryInputSchema,
  type PostEntryResult,
  postEntryResultSchema,
} from '@proofgate/schema';
import type { z } from 'zod';

// 연결부터 응답까지 호출 단위 제한 시간
const TIMEOUT_MS = 10_000;

export type PostingErrorCode = 'ERP_UNAVAILABLE' | 'ERP_BAD_RESPONSE' | 'ERP_CONFLICT' | 'ERP_INVALID_INPUT' | 'POST_VALUES_UNAVAILABLE';

const RETRYABLE: ReadonlySet<PostingErrorCode> = new Set(['ERP_UNAVAILABLE', 'ERP_BAD_RESPONSE']);

// 메시지는 사유 코드뿐, ERP 오류 원문은 개인정보가 섞일 수 있어 남기지 않음 (SPEC 7.12)
export class PostingError extends Error {
  readonly retryable: boolean;

  constructor(readonly code: PostingErrorCode) {
    super(code);
    this.retryable = RETRYABLE.has(code);
  }
}

// MCP 도구를 직접 호출하는 ERP 클라이언트, 호출마다 새로 연결해 ERP 재시작과 무관하게 동작
export class ErpClient {
  constructor(
    private readonly url: string,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  async postEntry(input: PostEntryInput): Promise<PostEntryResult> {
    const parsed = postEntryInputSchema.safeParse(input);
    if (!parsed.success) throw new PostingError('ERP_INVALID_INPUT');
    return this.call(ERP_POST_ENTRY, parsed.data, postEntryResultSchema);
  }

  async getEntry(idempotencyKey: string): Promise<ErpEntry | null> {
    return (await this.call(ERP_GET_ENTRY, { idempotencyKey }, getEntryResultSchema)).entry;
  }

  private async call<S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S): Promise<z.output<S>> {
    const client = new Client({ name: 'proofgate-worker', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(this.url)), { timeout: this.timeoutMs });
      const result = await client.callTool({ name, arguments: args }, { timeout: this.timeoutMs });
      if (result.isError === true) throw toolError(result.content);
      const output = schema.safeParse(result.structuredContent);
      if (!output.success) throw new PostingError('ERP_BAD_RESPONSE');
      return output.data;
    } catch (error) {
      if (error instanceof PostingError) throw error;
      throw new PostingError(ProtocolError.isInstance(error) && error.code === (ProtocolErrorCode.InvalidParams as number) ? 'ERP_INVALID_INPUT' : 'ERP_UNAVAILABLE');
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

function toolError(content: readonly { type: string; text?: unknown }[]): PostingError {
  const code = parseErrorCode(content[0]?.text);
  if (code === 'IDEMPOTENCY_CONFLICT') return new PostingError('ERP_CONFLICT');
  return new PostingError(code === 'INTERNAL' ? 'ERP_UNAVAILABLE' : 'ERP_BAD_RESPONSE');
}

function parseErrorCode(text: unknown): z.infer<typeof erpToolErrorSchema>['code'] | null {
  try {
    return erpToolErrorSchema.parse(JSON.parse(String(text))).code;
  } catch {
    return null;
  }
}
