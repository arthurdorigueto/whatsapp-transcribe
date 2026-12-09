import { describe, expect, it } from 'vitest';
import {
  BUNDLED_ENGINE_VERSION,
  compareVersions,
  getModelAvailability,
  parseVersion,
} from './engine-version.js';

describe('parseVersion', () => {
  it('parses semantic versions', () => {
    expect(parseVersion('0.6.0')).toEqual({ major: 0, minor: 6, patch: 0 });
    expect(parseVersion(' 12.34.56 ')).toEqual({ major: 12, minor: 34, patch: 56 });
  });

  it.each(['', '1', '1.2', '1.2.3.4', 'v1.2.3', '1.2.x', '1.-2.3'])('rejects %s', (value) => {
    expect(parseVersion(value)).toBeNull();
  });
});

describe('compareVersions', () => {
  it('orders by major, minor and patch', () => {
    expect(compareVersions('0.6.0', '0.6.0')).toBe(0);
    expect(compareVersions('0.6.0', '0.6.1')).toBe(-1);
    expect(compareVersions('0.7.0', '0.6.9')).toBe(1);
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
  });

  it('throws on malformed input', () => {
    expect(() => compareVersions('1.2', '1.2.3')).toThrow(/Cannot compare/);
  });
});

describe('getModelAvailability', () => {
  it('treats a missing minEngine as available', () => {
    expect(getModelAvailability(null)).toEqual({ available: true, reason: null, minEngine: null });
    expect(getModelAvailability(undefined)).toEqual({
      available: true,
      reason: null,
      minEngine: null,
    });
  });

  it('accepts an older or equal minimum', () => {
    expect(getModelAvailability('0.5.0')).toMatchObject({ available: true, reason: null });
    expect(getModelAvailability(BUNDLED_ENGINE_VERSION)).toMatchObject({ available: true });
  });

  it('marks a newer minimum as unsupported', () => {
    expect(getModelAvailability('0.6.1')).toEqual({
      available: false,
      reason: 'unsupported_engine',
      minEngine: '0.6.1',
    });
  });

  it('marks unparseable versions as unsupported', () => {
    expect(getModelAvailability('latest')).toMatchObject({
      available: false,
      reason: 'unsupported_engine',
    });
    expect(getModelAvailability('0.6.0', 'dev')).toMatchObject({
      available: false,
      reason: 'unsupported_engine',
    });
  });
});