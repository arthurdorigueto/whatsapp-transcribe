import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Checks the built manifests (run `npm run build` first). Skipped when a
 * target has not been built, so a plain `npm test` stays green on a fresh tree.
 */
const outputRoot = resolve(__dirname, '../../.output');
const targets = ['chrome-mv3', 'firefox-mv2'];
const sizes = ['16', '32', '48', '96', '128'];

function iconFiles(map: unknown): string[] {
  return typeof map === 'object' && map !== null ? Object.values(map as Record<string, string>) : [];
}

describe.each(targets)('built manifest %s', (target) => {
  const manifestPath = resolve(outputRoot, target, 'manifest.json');
  it.skipIf(!existsSync(manifestPath))('declares icons and a toolbar icon that exist', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const toolbar = (manifest.action ?? manifest.browser_action)?.default_icon;
    for (const map of [manifest.icons, toolbar]) {
      expect(Object.keys(map ?? {}).sort()).toEqual([...sizes].sort());
      for (const file of iconFiles(map)) {
        expect(existsSync(resolve(outputRoot, target, file)), file).toBe(true);
      }
    }
  });
});

describe('committed icon sources', () => {
  it('has the SVG and every PNG size', () => {
    expect(existsSync(resolve(__dirname, '../../assets/icon.svg'))).toBe(true);
    for (const size of sizes) {
      expect(existsSync(resolve(__dirname, `../../public/icons/${size}.png`)), size).toBe(true);
    }
  });
});

describe('icon files', () => {
  const dir = resolve(__dirname, '../../public/icons');

  it('are PNGs of the size in their name', () => {
    for (const size of sizes) {
      const png = readFileSync(resolve(dir, `${size}.png`));
      expect(png.subarray(1, 4).toString('latin1'), size).toBe('PNG');
      expect(png.readUInt32BE(16), `${size} width`).toBe(Number(size));
      expect(png.readUInt32BE(20), `${size} height`).toBe(Number(size));
    }
  });

  it('are not blank: a bigger drawing compresses to a bigger file', () => {
    // A cut or empty render (a bug of the generator once left 96 px almost
    // empty) compresses to far less than the smaller sizes.
    const bytes = sizes.map((size) => readFileSync(resolve(dir, `${size}.png`)).length);
    for (let i = 1; i < bytes.length; i++) {
      expect(bytes[i], `${sizes[i]}px file`).toBeGreaterThan(bytes[i - 1] ?? 0);
    }
  });
});
