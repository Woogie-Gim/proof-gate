import { Controller, Get, Param, ParseUUIDPipe, Post, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Roles } from '../auth/access';
import { DocumentsService, type DocumentView, type UploadFile, type UploadResponse } from './documents.service';

// 한 요청의 파일 수와 파일당 크기 상한
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

@Controller('documents')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  // multipart files 필드로 서류 세트 업로드
  @Roles('UPLOADER')
  @Post()
  @UseInterceptors(FilesInterceptor('files', MAX_FILES, { limits: { fileSize: MAX_FILE_BYTES } }))
  upload(@UploadedFiles() files: UploadFile[] | undefined): Promise<UploadResponse> {
    return this.documents.upload(files ?? []);
  }

  @Roles('UPLOADER', 'REVIEWER', 'ADMIN')
  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<DocumentView> {
    return this.documents.get(id);
  }
}
