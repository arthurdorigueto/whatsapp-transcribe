import { describe, expect, it } from 'vitest';
import { AppError } from '@whatsapp-transcribe/core';
import { loadBundledCatalog } from './bundled-catalog.js';
import { asrModels, findModel, formatBytes, toModelDescriptor, toModelDescriptors } from './descriptor.js';
import { downloadUrls, requireFile, resolveDownloadUrl } from './download.js';

const REVISION = '6687f30c4bcc9c8b1a4c4f9a33d5b9e0d1a1b33f';

describe('resolveDownloadUrl', () => {
  it('builds the Hugging Face resolve URL', () => {
    expect(resolveDownloadUrl('handy-computer/whisper-tiny-gguf', REVISION, 'whisper-tiny-Q8_0.gguf')).toBe(
      `https://huggingface.co/handy-computer/whisper-tiny-gguf/resolve/${REVISION}/whisper-tiny-Q8_0.gguf`,
    );
  });

  it('keeps dots, dashes and underscores intact', () => {
    expect(resolveDownloadUrl('org/repo', REVISION, 'model-v2.1_Q8_0.gguf')).toMatch(
      /\/model-v2\.1_Q8_0\.gguf$/,
    );
  });

  it.each<{ label: string; repository: string; revision: string; filename: string }>([
    { label: 'repository without owner', repository: 'whisper-tiny', revision: REVISION, filename: 'x.gguf' },
    {
      label: 'repository with traversal',
      repository: 'org/../repo',
      revision: REVISION,
      filename: 'x.gguf',
    },
    { label: 'short revision', repository: 'org/repo', revision: 'abc', filename: 'x.gguf' },
    { label: 'revision with non-hex', repository: 'org/repo', revision: 'z'.repeat(40), filename: 'x.gguf' },
    { label: 'absolute filename', repository: 'org/repo', revision: REVISION, filename: '/etc/passwd' },
    { label: 'dotfile', repository: 'org/repo', revision: REVISION, filename: '.env' },
    { label: 'filename with traversal', repository: 'org/repo', revision: REVISION, filename: '../x.gguf' },
    { label: 'filename with spaces', repository: 'org/repo', revision: REVISION, filename: 'a b.gguf' },
  ])('rejects a $label', ({ repository, revision, filename }) => {
    expect(() => resolveDownloadUrl(repository, revision, filename)).toThrow(AppError);
  });
});

describe('catalog descriptor mapping', () => {
  const catalog = loadBundledCatalog();

  it('lists only ASR models for the picker', () => {
    const asr = asrModels(catalog);
    expect(asr.length).toBeGreaterThan(0);
    expect(asr.every((model) => model.role === 'asr')).toBe(true);
  });

  it('maps whisper-tiny to a ModelDescriptor', () => {
    const tiny = findModel(catalog, 'whisper-tiny');
    expect(tiny).toBeDefined();
    const descriptor = toModelDescriptor(tiny!);
    expect(descriptor.id).toBe('whisper-tiny');
    expect(descriptor.defaultQuant).toBe('Q8_0');
    expect(descriptor.sizeBytes).toBe(45_981_088);
    expect(descriptor.capabilities.streaming).toBe(false);
    expect(descriptor.languages).toContain('en');
  });

  it('produces one descriptor per ASR model with a positive size', () => {
    const descriptors = toModelDescriptors(catalog);
    expect(descriptors).toHaveLength(asrModels(catalog).length);
    expect(descriptors.every((descriptor) => descriptor.sizeBytes > 0)).toBe(true);
  });

  it('requires the requested quantization to exist', () => {
    const tiny = findModel(catalog, 'whisper-tiny')!;
    expect(requireFile(tiny).filename).toBe('whisper-tiny-Q8_0.gguf');
    expect(() => requireFile(tiny, 'NOPE')).toThrow(/no file for quantization/);
  });

  it('returns a single Hugging Face URL (mirror dropped)', () => {
    const tiny = findModel(catalog, 'whisper-tiny')!;
    const urls = downloadUrls(tiny);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('huggingface.co/handy-computer/whisper-tiny-gguf/resolve/');
  });
});

describe('formatBytes', () => {
  it('formats catalog sizes in pt-BR', () => {
    expect(formatBytes(45_981_088).replace(/\u00a0/g, ' ')).toBe('43,9 MB');
    expect(formatBytes(1_500).replace(/\u00a0/g, ' ')).toBe('1,5 KB');
    expect(formatBytes(12)).toBe('12 B');
  });
});