// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyButton, inlineError } from './components';

afterEach(() => vi.useRealTimers());

describe('copyButton', () => {
  it('says "Copiado" for 1.5 s and then goes back, with no pop-up', async () => {
    vi.useFakeTimers();
    const button = copyButton({ text: 'Copiar', copy: async () => true });
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(button.textContent).toBe('Copiado');
    await vi.advanceTimersByTimeAsync(1_600);
    expect(button.textContent).toBe('Copiar');
  });

  it('says so inline when the copy failed', async () => {
    vi.useFakeTimers();
    const button = copyButton({ text: 'Copiar', copy: async () => false });
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(button.textContent).toBe('Não copiou');
  });
});

describe('inlineError', () => {
  it('offers a retry only when there is one', () => {
    const done = vi.fn();
    const retry = vi.fn();
    const withRetry = inlineError({ text: 'falhou', retry }, done);
    withRetry.querySelector('button')?.click();
    expect(done).toHaveBeenCalled();
    expect(retry).toHaveBeenCalled();
    expect(withRetry.getAttribute('role')).toBe('alert');
    expect(inlineError({ text: 'falhou' }, done).querySelector('button')?.textContent).toBe('Fechar');
  });
});
