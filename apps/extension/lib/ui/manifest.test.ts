import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { uiManifest } from './manifest';

describe('ui manifest', () => {
  it('has no options page: the popup is the whole UI', () => {
    const manifest = uiManifest() as Record<string, unknown>;
    expect(manifest.options_ui).toBeUndefined();
    expect(manifest.options_page).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('open_in_tab');
    expect(existsSync(resolve(__dirname, '../../entrypoints/options'))).toBe(false);
    expect(existsSync(resolve(__dirname, '../../entrypoints/popup/index.html'))).toBe(true);
  });
});
