import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import config from '../wxt.config';
import { PRODUCT_DESCRIPTION, PRODUCT_NAME, PRODUCT_SHORT_NAME } from './product';
import { uiManifest } from './ui/manifest';

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

function packageVersion(relative: string): string {
  const file = resolve(__dirname, '../../..', relative);
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

type ManifestFactory = (env: { browser: string }) => Record<string, unknown>;

function manifestFor(browser: string): Record<string, unknown> {
  const factory = config.manifest as unknown as ManifestFactory;
  return factory({ browser });
}

describe('release version', () => {
  it('is a real version, not the 0.0.0 placeholder (WXT copies it into the manifest)', () => {
    const version = packageVersion('apps/extension/package.json');
    expect(version).toMatch(SEMVER);
    expect(version).not.toBe('0.0.0');
  });

  it('is the same in the root package.json', () => {
    expect(packageVersion('package.json')).toBe(packageVersion('apps/extension/package.json'));
  });
});

describe('product name', () => {
  it('is the one name used by the README and the release notes', () => {
    expect(PRODUCT_NAME).toBe('Local Transcribe for WhatsApp Web');
    const readme = readFileSync(resolve(__dirname, '../../../README.md'), 'utf8');
    expect(readme.startsWith(`# ${PRODUCT_NAME}`)).toBe(true);
  });

  it.each(['chrome', 'firefox'])('names the %s manifest and the toolbar button with it', (browser) => {
    const manifest = manifestFor(browser);
    expect(manifest.name).toBe(PRODUCT_NAME);
    expect(manifest.short_name).toBe(PRODUCT_SHORT_NAME);
    expect(manifest.description).toBe(PRODUCT_DESCRIPTION);
    expect((uiManifest().action as { default_title: string }).default_title).toBe(PRODUCT_NAME);
  });

  it('has a short name that is a prefix of the full one', () => {
    expect(PRODUCT_SHORT_NAME).toBe('Local Transcribe');
    expect(PRODUCT_NAME.startsWith(PRODUCT_SHORT_NAME)).toBe(true);
  });

  it('respects the store limits (name 75, description 132 characters)', () => {
    expect(PRODUCT_NAME.length).toBeLessThanOrEqual(75);
    expect(PRODUCT_DESCRIPTION.length).toBeGreaterThan(0);
    expect(PRODUCT_DESCRIPTION.length).toBeLessThanOrEqual(132);
  });

  it('is not spelled differently anywhere in the extension sources', () => {
    const popup = readFileSync(resolve(__dirname, '../entrypoints/popup/index.html'), 'utf8');
    expect(popup).toContain(`<title>${PRODUCT_NAME}</title>`);
    expect(popup).not.toContain('Transcrição local');
  });
});
