/**
 * Browser side effects the UI needs: download a generated file and copy text.
 * Both are tiny wrappers so the rest of the UI stays testable.
 */

import type { ExportedFile } from '@whatsapp-transcribe/core';

const DOWNLOAD_URL_TTL_MS = 30_000;

/**
 * Downloads an `ExportedFile` without the `downloads` permission: the popup
 * creates a blob URL and clicks a synthetic anchor.
 */
export function downloadFile(file: ExportedFile): void {
  const blob = new Blob([file.contents], { type: file.mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // A popup closes immediately after a download; revoke on the next tick after
  // the browser has picked the URL up (30 s is generous but harmless).
  window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_TTL_MS);
}

/**
 * Clipboard write with a `document.execCommand` fallback, because popups can
 * momentarily lack focus when the click is handled.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fall through to the legacy path.
  }

  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}