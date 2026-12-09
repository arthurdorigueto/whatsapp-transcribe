import { describe, expect, it } from 'vitest';
import { base64ByteLength, JobRegistry, UploadRegistry } from './registry';
import type { VoiceMessageRef } from '@whatsapp-transcribe/core';

const MESSAGE: VoiceMessageRef = {
  chatId: 'chat-1',
  messageId: 'msg-1',
  chatTitle: 'Chat',
  senderName: null,
  sentAt: null,
  durationMs: 1_000,
  outgoing: false,
};

function frame(index: number, totalChunks: number, base64: string) {
  return { index, totalChunks, dataBase64: base64 };
}

function registry(options: { maxBufferedBytes?: number; maxUploadsPerSession?: number } = {}) {
  let counter = 0;
  return new UploadRegistry({ newId: () => `upload-${(counter += 1)}`, ...options });
}

function start(byteLength: number, totalChunks: number) {
  return {
    uploadId: 'ignored',
    mimeType: 'audio/ogg',
    byteLength,
    totalChunks,
    message: MESSAGE,
  };
}

describe('base64ByteLength', () => {
  it('accounts for padding', () => {
    expect(base64ByteLength('')).toBe(0);
    expect(base64ByteLength('AAAA')).toBe(3);
    expect(base64ByteLength('AAA=')).toBe(2);
    expect(base64ByteLength('AA==')).toBe(1);
  });

  it('rejects a malformed payload', () => {
    expect(() => base64ByteLength('AAA')).toThrow(/multiple of 4/);
  });
});

describe('UploadRegistry', () => {
  it('hides an upload from every other session', () => {
    const uploads = registry();
    const upload = uploads.create('page-1', start(3, 1));

    expect(() => uploads.addChunk(upload.uploadId, 'page-2', frame(0, 1, 'AAAA'))).toThrow(
      /another tab/,
    );
    expect(() => uploads.take(upload.uploadId, 'page-2')).toThrow(/another tab/);
    expect(() => uploads.abort(upload.uploadId, 'page-2')).toThrow(/another tab/);
    expect(uploads.size).toBe(1);
  });

  it('sums frames, hands the upload over and keeps the frames until release', () => {
    const uploads = registry();
    const upload = uploads.create('page-1', start(5, 2));

    expect(uploads.addChunk(upload.uploadId, 'page-1', frame(0, 2, 'AAA='))).toBe(2);
    expect(uploads.addChunk(upload.uploadId, 'page-1', frame(1, 2, 'AAAA'))).toBe(5);
    expect(uploads.bytes).toBe(5);

    const taken = uploads.take(upload.uploadId, 'page-1');
    expect(UploadRegistry.orderFrames(taken).map((chunk) => chunk.index)).toEqual([0, 1]);

    UploadRegistry.release(taken);
    expect(taken.frames.size).toBe(0);
    expect(taken.receivedBytes).toBe(0);
    expect(uploads.size).toBe(0);
  });

  it('refuses an incomplete upload', () => {
    const uploads = registry();
    const upload = uploads.create('page-1', start(6, 2));
    uploads.addChunk(upload.uploadId, 'page-1', frame(0, 2, 'AAAA'));

    expect(() => uploads.take(upload.uploadId, 'page-1')).toThrow(/Incomplete upload/);
  });

  it('rejects duplicates, out-of-range indexes and byte overflows', () => {
    const uploads = registry();
    const upload = uploads.create('page-1', start(4, 2));
    uploads.addChunk(upload.uploadId, 'page-1', frame(0, 2, 'AAAA'));

    expect(() => uploads.addChunk(upload.uploadId, 'page-1', frame(0, 2, 'AAAA'))).toThrow(
      /already received/,
    );
    expect(() => uploads.addChunk(upload.uploadId, 'page-1', frame(2, 2, 'AAAA'))).toThrow(
      /out of range/,
    );
    expect(() => uploads.addChunk(upload.uploadId, 'page-1', frame(1, 3, 'AAAA'))).toThrow(
      /does not match/,
    );
    expect(() => uploads.addChunk(upload.uploadId, 'page-1', frame(1, 2, 'AAAAAAAA'))).toThrow(
      /exceeds/,
    );
  });

  it('enforces the memory ceiling and the per-session upload cap', () => {
    const uploads = registry({ maxBufferedBytes: 4, maxUploadsPerSession: 1 });
    const upload = uploads.create('page-1', start(6, 2));
    uploads.addChunk(upload.uploadId, 'page-1', frame(0, 2, 'AAAA'));

    expect(() => uploads.create('page-1', start(3, 1))).toThrow(/Too many uploads/);
    expect(() => uploads.addChunk(upload.uploadId, 'page-1', frame(1, 2, 'AAAA'))).toThrow(
      /Too much audio/,
    );
  });

  it('drops every upload of a session that disconnected', () => {
    const uploads = registry();
    uploads.create('page-1', start(3, 1));
    uploads.create('page-2', start(3, 1));

    uploads.dropSession('page-1');
    expect(uploads.size).toBe(1);
    expect(uploads.bytes).toBe(0);
  });
});

describe('JobRegistry', () => {
  const record = {
    jobId: 'job-1',
    sessionId: 'page-1',
    uploadId: 'upload-1',
    message: MESSAGE,
    dumpId: null,
    modelId: 'fake-tiny',
    language: 'pt' as const,
    startedAt: new Date(0).toISOString(),
  };

  it('settles a job exactly once', () => {
    const jobs = new JobRegistry();
    jobs.add(record);

    expect(jobs.settle('job-1')?.jobId).toBe('job-1');
    expect(jobs.settle('job-1')).toBeNull();
    expect(jobs.size).toBe(0);
  });

  it('remembers a cancel and lists jobs per session', () => {
    const jobs = new JobRegistry();
    jobs.add(record);
    jobs.add({ ...record, jobId: 'job-2', sessionId: 'page-2' });

    expect(jobs.markCancelled('job-1')?.cancelled).toBe(true);
    expect(jobs.markCancelled('job-404')).toBeUndefined();
    expect(jobs.bySession('page-1').map((job) => job.jobId)).toEqual(['job-1']);
    expect(jobs.dropSession('page-2').map((job) => job.jobId)).toEqual(['job-2']);
    expect(jobs.size).toBe(1);
  });
});
