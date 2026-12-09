/**
 * Saves a generated file from the page the extension runs in, with a blob URL
 * and a synthetic anchor: no `downloads` permission needed, and it works while
 * the popup is closed.
 */

import type { ExportedFile } from '@whatsapp-transcribe/core';

const REVOKE_AFTER_MS = 60_000;

export function saveFile(file: ExportedFile, doc: Document = document): void {
  const blob = new Blob([file.contents], { type: file.mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = file.filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  doc.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}
