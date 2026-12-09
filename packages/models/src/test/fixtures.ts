/** Deterministic catalog + bytes shared by the models tests. */

import type { Catalog } from '../catalog/schema.js';
import { parseCatalog } from '../catalog/schema.js';
import { Sha256 } from '../sha256.js';

export const TEST_REVISION = 'a'.repeat(40);

export type TestCatalog = {
  readonly catalog: Catalog;
  /** Bytes of `tiny-test` default Q8_0 file. */
  readonly bytes: Uint8Array;
  /** Bytes of the optional F16 quantization. */
  readonly altBytes: Uint8Array;
  /** Bytes of `future-test`. */
  readonly futureBytes: Uint8Array;
  readonly source: string;
};

function makeBytes(length: number, seed: number): Uint8Array {
  const result = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = (index * 31 + seed) % 251;
  }
  return result;
}

function digest(data: Uint8Array): string {
  const sha = new Sha256();
  sha.update(data);
  return sha.hexDigest();
}

export function makeTestCatalog(): TestCatalog {
  const defaultBytes = makeBytes(4096, 7);
  const altBytes = makeBytes(2048, 11);
  const futureBytes = makeBytes(512, 19);

  const raw = {
    schema: 2,
    transcribeCpp: '0.6.0',
    languageDetector: null,
    englishPicks: { best: null, fast: null, accurate: null },
    models: [
      {
        id: 'tiny-test',
        name: 'Tiny Test',
        description: 'Synthetic model used by tests',
        repository: 'acme/tiny-gguf',
        revision: TEST_REVISION,
        previousRevisions: [],
        license: 'MIT',
        family: 'whisper',
        parameters: 'tiny',
        languages: ['pt', 'en'],
        capabilities: {
          streaming: false,
          translate: true,
          languageDetection: true,
          timestamps: true,
          diarize: false,
        },
        quant: 'Q8_0',
        role: 'asr',
        curated: true,
        minEngine: null,
        timestampGranularities: ['segment'],
        maxAudioSeconds: 30,
        longFormStrategy: null,
        files: {
          Q8_0: { filename: 'tiny.gguf', size: defaultBytes.byteLength, sha256: digest(defaultBytes) },
          F16: { filename: 'tiny-f16.gguf', size: altBytes.byteLength, sha256: digest(altBytes) },
        },
      },
      {
        id: 'future-test',
        name: 'Future Test',
        description: 'Needs a newer engine',
        repository: 'acme/future-gguf',
        revision: TEST_REVISION,
        previousRevisions: [],
        license: null,
        family: 'whisper',
        parameters: null,
        languages: ['pt'],
        capabilities: {
          streaming: false,
          translate: false,
          languageDetection: false,
          timestamps: false,
          diarize: false,
        },
        quant: 'Q8_0',
        role: 'asr',
        curated: false,
        minEngine: '9.9.9',
        timestampGranularities: [],
        maxAudioSeconds: null,
        longFormStrategy: null,
        files: {
          Q8_0: { filename: 'future.gguf', size: futureBytes.byteLength, sha256: digest(futureBytes) },
        },
      },
    ],
  };

  return {
    catalog: parseCatalog(raw),
    bytes: defaultBytes,
    altBytes,
    futureBytes,
    source: JSON.stringify(raw),
  };
}
