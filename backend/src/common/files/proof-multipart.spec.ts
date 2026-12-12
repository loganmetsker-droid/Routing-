import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FileInterceptor } from '@nestjs/platform-express';
import request from 'supertest';
import { PROOF_UPLOAD_OPTIONS } from './proof-upload-options';

@Controller('proof-parser-test')
class ParserHarness {
  @Post()
  @UseInterceptors(FileInterceptor('file', PROOF_UPLOAD_OPTIONS))
  upload(@UploadedFile() file: { size: number }) { return { size: file?.size ?? 0 }; }
}

describe('patched proof multipart parser (isolated harness)', () => {
  let app: any;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [ParserHarness] }).compile();
    app = module.createNestApplication({ logger: false }); await app.init();
  });
  afterAll(async () => { await app?.close(); });
  it('accepts a bounded file and keeps the server healthy after truncated multipart', async () => {
    await request(app.getHttpServer()).post('/proof-parser-test').set('Content-Type', 'multipart/form-data; boundary=audit')
      .send('--audit\r\nContent-Disposition: form-data; name="file"; filename="test.txt"\r\n\r\nunfinished').expect(400);
    await request(app.getHttpServer()).post('/proof-parser-test').attach('file', Buffer.from('synthetic'), 'test.txt').expect(201).expect({ size: 9 });
  });
  it('rejects oversized files and extra files', async () => {
    await request(app.getHttpServer()).post('/proof-parser-test').attach('file', Buffer.alloc(PROOF_UPLOAD_OPTIONS.limits.fileSize + 1), 'large.bin').expect(413);
    await request(app.getHttpServer()).post('/proof-parser-test').attach('file', Buffer.from('one'), 'a.txt').attach('file', Buffer.from('two'), 'b.txt').expect(400);
  });
  it('bounds field names, values and field counts', async () => {
    await request(app.getHttpServer()).post('/proof-parser-test').field('x'.repeat(101), 'test').expect(400);
    await request(app.getHttpServer()).post('/proof-parser-test').field('metadata', 'x'.repeat(65537)).expect(400);
    let attempt = request(app.getHttpServer()).post('/proof-parser-test');
    for (let i = 0; i < 17; i++) attempt = attempt.field(`field${i}`, 'test');
    await attempt.expect(400);
  });
});
