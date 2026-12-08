import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineQueueService } from '../queue/pipeline-queue.service';
import { sha256Hex, storageKey } from '../storage/storage-key';
import { StorageService } from '../storage/storage.service';
import { sniffMimeType } from './mime';

export interface UploadFile {
  buffer: Buffer;
  originalname: string;
}

export interface UploadResponse {
  claimId: string;
  documents: { id: string; fileHash: string; status: string }[];
}

export interface DocumentView {
  id: string;
  claimId: string;
  type: string | null;
  status: string;
  fileHash: string;
  reviewReasons: string[];
}

// 업로드 1회 = claim 1건, 문서 세트는 업로드 시점에 고정
@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly queue: PipelineQueueService,
  ) {}

  // 전 파일 형식 확인 후 원본 저장, claim과 문서를 한 트랜잭션으로 만들고 커밋 후 MASK 잡 등록
  async upload(files: readonly UploadFile[]): Promise<UploadResponse> {
    if (files.length === 0) {
      throw new BadRequestException('files 필드에 파일 1개 이상 필요');
    }
    const prepared = files.map((file) => {
      const mimeType = sniffMimeType(file.buffer);
      if (mimeType === null) {
        throw new BadRequestException(`허용하지 않는 파일 형식: ${file.originalname}`);
      }
      const fileHash = sha256Hex(file.buffer);
      return { buffer: file.buffer, mimeType, fileHash, s3Key: storageKey('originals', fileHash) };
    });

    for (const file of prepared) {
      await this.storage.put(file.s3Key, file.buffer, file.mimeType);
    }

    const { claim, documents } = await this.prisma.$transaction(async (tx) => {
      const created = await tx.claim.create({ data: {} });
      const docs = [];
      for (const file of prepared) {
        docs.push(await tx.document.create({ data: { claimId: created.id, fileHash: file.fileHash, s3Key: file.s3Key } }));
      }
      return { claim: created, documents: docs };
    });

    for (const doc of documents) {
      await this.queue.enqueue(doc.id, 'MASK');
    }
    return {
      claimId: claim.id,
      documents: documents.map((doc) => ({ id: doc.id, fileHash: doc.fileHash, status: doc.status })),
    };
  }

  async get(id: string): Promise<DocumentView> {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: { reviewTasks: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (doc === null) {
      throw new NotFoundException(`문서 없음: ${id}`);
    }
    const reasons = doc.reviewTasks[0]?.reasons;
    return {
      id: doc.id,
      claimId: doc.claimId,
      type: doc.type,
      status: doc.status,
      fileHash: doc.fileHash,
      reviewReasons: Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === 'string') : [],
    };
  }
}
