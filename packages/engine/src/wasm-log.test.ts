import { describe, expect, it, vi } from 'vitest';
import { routeEngineLine, routeEngineOutput, type EngineLogSink } from './wasm.js';

function sink(): EngineLogSink & { calls: string[] } {
  const calls: string[] = [];
  const record = (level: string) => (...data: unknown[]) => {
    calls.push(`${level}:${data.join(' ')}`);
  };
  return { calls, debug: record('debug'), warn: record('warn'), error: record('error') };
}

describe('routeEngineLine', () => {
  it('sends info and debug to console.debug', () => {
    for (const level of ['info', 'debug']) {
      const logs = sink();
      routeEngineLine(`[transcribe ${level}] cohere_v2: weights memory-mapped`, logs);
      expect(logs.calls).toEqual(['debug:cohere_v2: weights memory-mapped']);
    }
  });

  it('keeps warn and error at their level', () => {
    const logs = sink();
    routeEngineLine('[transcribe warn] sched buffer exhausted', logs);
    routeEngineLine('[transcribe error] decode failed', logs);
    expect(logs.calls).toEqual(['warn:sched buffer exhausted', 'error:decode failed']);
  });

  it('reports unprefixed output as an error', () => {
    const logs = sink();
    routeEngineLine('wasm trap: unreachable', logs);
    routeEngineLine('[transcribe verbose] unknown level', logs);
    expect(logs.calls).toEqual(['error:wasm trap: unreachable', 'error:[transcribe verbose] unknown level']);
  });

  it('accepts an empty message', () => {
    const logs = sink();
    routeEngineLine('[transcribe info]', logs);
    expect(logs.calls).toEqual(['debug:']);
  });

  it('uses the global console by default', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    try {
      routeEngineLine('[transcribe debug] hello');
      expect(debug).toHaveBeenCalledWith('hello');
    } finally {
      debug.mockRestore();
    }
  });
});

describe('routeEngineOutput', () => {
  it('routes every line of a chunk, dropping the line endings', () => {
    const logs = sink();
    routeEngineOutput(
      '[transcribe info] one\n[transcribe debug] two\n[transcribe warn] three\r\n',
      logs,
    );
    expect(logs.calls).toEqual(['debug:one', 'debug:two', 'warn:three']);
  });

  it('ignores blank lines and empty chunks', () => {
    const logs = sink();
    routeEngineOutput('', logs);
    routeEngineOutput('\n\n', logs);
    expect(logs.calls).toEqual([]);
  });
});
