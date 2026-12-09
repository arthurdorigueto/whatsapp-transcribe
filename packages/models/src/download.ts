/**
 * Download URL construction for catalog files.
 *
 * Weights come from Hugging Face only. `huggingface.co/<repo>/resolve/...`
 * answers with a 302 to the real object store (`*.hf.co` for LFS files, the
 * same-origin resolve cache for small git blobs), so the extension needs host
 * permissions for both origins and lets `fetch` follow the redirect.
 *
 * The old `blob.handy.computer` mirror was dropped: keeping one origin makes
 * the security surface smaller and Hugging Face already has CDN redundancy.
 */

import { AppError } from '@whatsapp-transcribe/core';
import type { CatalogFile, CatalogModel } from './catalog/schema.js';

export const HUGGING_FACE_ORIGIN = 'https://huggingface.co';

const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const REVISION_PATTERN = /^[0-9a-f]{7,64}$/;
const FILENAME_PATTERN = /^[A-Za-z0-9._+-]+$/;

export function assertValidRepository(repository: string): void {
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new AppError('invalid_request', `Invalid Hugging Face repository: ${repository}`);
  }
}

export function assertValidRevision(revision: string): void {
  if (!REVISION_PATTERN.test(revision)) {
    throw new AppError('invalid_request', `Invalid catalog revision: ${revision}`);
  }
}

export function assertValidFilename(filename: string): void {
  if (!FILENAME_PATTERN.test(filename) || filename.startsWith('.')) {
    throw new AppError('invalid_request', `Invalid catalog filename: ${filename}`);
  }
}

/** Immutable URL: the revision is a pinned commit, so the path never changes. */
export function resolveDownloadUrl(repository: string, revision: string, filename: string): string {
  assertValidRepository(repository);
  assertValidRevision(revision);
  assertValidFilename(filename);
  return `${HUGGING_FACE_ORIGIN}/${repository}/resolve/${revision}/${encodeURIComponent(filename)}`;
}

/** Download candidates in the order the store should try them (one origin). */
export function downloadUrls(model: CatalogModel, quant: string = model.quant): string[] {
  const file = requireFile(model, quant);
  return [resolveDownloadUrl(model.repository, model.revision, file.filename)];
}

export function requireFile(model: CatalogModel, quant: string = model.quant): CatalogFile {
  const file = model.files[quant];
  if (file === undefined) {
    throw new AppError('invalid_request', `Model ${model.id} has no file for quantization ${quant}`);
  }
  return file;
}