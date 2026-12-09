// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { InlineTranscriptState, VoiceMessageRef } from '@whatsapp-transcribe/core';
import { InlineUiController, bubbleOf } from './rows';
import { audioRows } from './dom';

function docWithRow(id: string): Document {
  document.body.innerHTML = `
    <div id="main"><div role="row" data-id="${id}">
      <div role="slider" aria-valuemax="30" aria-valuetext="0:00 / 0:30"></div>
      <button aria-label="Reproduzir"></button>
    </div></div>`;
  return document;
}

function shadowButton(host: Element, label: string): HTMLButtonElement {
  const root = (host as HTMLElement).shadowRoot;
  const button = [...(root?.querySelectorAll('button') ?? [])].find(
    (candidate) => candidate.textContent === label,
  );
  if (button === undefined) throw new Error(`button ${label} not found`);
  return button as HTMLButtonElement;
}

describe('inline UI controller', () => {
  it('mounts one host per row, survives row replacement and keeps state', () => {
    const doc = docWithRow('ABC');
    const states = new Map<string, InlineTranscriptState>();
    const onRequest = vi.fn((ref: VoiceMessageRef) => {
      states.set(ref.messageId, { status: 'pending' });
    });
    const controller = new InlineUiController(
      doc,
      {
        onRequest,
        onFallbackConfirmed: vi.fn(),
        onCopy: vi.fn(),
        stateFor: (id) => states.get(id) ?? null,
      },
      false,
    );

    const refs = controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(doc));
    expect(refs).toHaveLength(1);
    const hosts = doc.querySelectorAll('wa-transcribe-inline');
    expect(hosts).toHaveLength(1);
    const host = hosts[0]!;
    const shadow = host.shadowRoot!;
    expect(shadow.querySelector('[role="status"]')?.textContent).toBe('Transcrevendo…');
    expect(shadow.querySelector('style')?.textContent).toContain(":host([data-theme='dark'])");

    shadowButton(host, 'Transcrever').click();
    expect(onRequest).toHaveBeenCalledTimes(1);
    controller.setStateByMessageId('ABC', {
      status: 'done',
      text: '<img src=x onerror=alert(1)>',
      language: null,
      modelId: 'test',
      createdAt: new Date(0).toISOString(),
    });
    const text = shadow.querySelector('.text');
    expect(text?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(shadow.querySelector('.text img')).toBeNull();

    // WhatsApp replaces the row node while scrolling.
    const oldRow = doc.querySelector('[role="row"]')!;
    const newRow = oldRow.cloneNode(true) as HTMLElement;
    for (const stale of newRow.querySelectorAll('wa-transcribe-inline')) stale.remove();
    oldRow.replaceWith(newRow);
    controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(doc));
    expect(newRow.contains(host)).toBe(true);
    expect(doc.querySelectorAll('wa-transcribe-inline')).toHaveLength(1);
    expect(shadow.querySelector('.text')?.textContent).toContain('<img');
  });

  it('keeps an expanded transcript expanded across rescans and refreshes', () => {
    const doc = docWithRow('LONG');
    const longText = Array.from({ length: 30 }, (_unused, index) => `Linha ${index} do áudio.`).join('\n');
    const done: InlineTranscriptState = {
      status: 'done',
      text: longText,
      language: 'pt',
      modelId: 'test',
      createdAt: new Date(0).toISOString(),
    };
    const controller = new InlineUiController(
      doc,
      {
        onRequest: vi.fn(),
        onFallbackConfirmed: vi.fn(),
        onCopy: vi.fn(),
        stateFor: () => done,
      },
      false,
    );
    const chat = { chatId: 'c', title: 'Ana', isGroup: false };

    controller.sync(chat, audioRows(doc));
    const host = doc.querySelector('wa-transcribe-inline') as HTMLElement;
    shadowButton(host, 'Mostrar mais').click();

    // Queue updates and rescans hit the same row again and again.
    for (let round = 0; round < 3; round += 1) {
      controller.sync(chat, audioRows(doc));
      controller.refreshStates();
      controller.setStateByMessageId('LONG', done);
    }

    expect(doc.querySelectorAll('wa-transcribe-inline')).toHaveLength(1);
    expect(doc.querySelector('wa-transcribe-inline')).toBe(host);
    expect(shadowButton(host, 'Mostrar menos').getAttribute('aria-expanded')).toBe('true');
  });

  describe('remembering which transcripts the user expanded', () => {
    const longText = Array.from({ length: 30 }, (_unused, index) => `Linha ${index} do áudio.`).join('\n');
    const doneWith = (text: string): InlineTranscriptState => ({
      status: 'done',
      text,
      language: 'pt',
      modelId: 'test',
      createdAt: new Date(0).toISOString(),
    });
    const chatA = { chatId: 'a', title: 'Ana', isGroup: false };

    function setup(texts: Map<string, string>): { doc: Document; controller: InlineUiController } {
      const doc = docWithRow('ROW1');
      const controller = new InlineUiController(
        doc,
        {
          onRequest: vi.fn(),
          onFallbackConfirmed: vi.fn(),
          onCopy: vi.fn(),
          stateFor: (id) => (texts.has(id) ? doneWith(texts.get(id) as string) : null),
        },
        false,
      );
      return { doc, controller };
    }

    /** WhatsApp drops the row when it scrolls away and builds a new one on the way back. */
    function scrollAwayAndBack(doc: Document, controller: InlineUiController, chat = chatA): void {
      doc.body.innerHTML = '';
      controller.sync(chat, audioRows(doc));
      docWithRow('ROW1');
      controller.sync(chat, audioRows(doc));
    }

    it('brings an expanded transcript back expanded after its row left and returned', () => {
      const { doc, controller } = setup(new Map([['ROW1', longText]]));
      controller.sync(chatA, audioRows(doc));
      shadowButton(doc.querySelector('wa-transcribe-inline') as HTMLElement, 'Mostrar mais').click();

      scrollAwayAndBack(doc, controller);

      const host = doc.querySelector('wa-transcribe-inline') as HTMLElement;
      expect(shadowButton(host, 'Mostrar menos').getAttribute('aria-expanded')).toBe('true');
    });

    it('leaves a transcript the user never expanded collapsed', () => {
      const { doc, controller } = setup(new Map([['ROW1', longText]]));
      controller.sync(chatA, audioRows(doc));

      scrollAwayAndBack(doc, controller);

      const host = doc.querySelector('wa-transcribe-inline') as HTMLElement;
      expect(shadowButton(host, 'Mostrar mais').getAttribute('aria-expanded')).toBe('false');
    });

    it('forgets a transcript the user collapsed again', () => {
      const { doc, controller } = setup(new Map([['ROW1', longText]]));
      controller.sync(chatA, audioRows(doc));
      const first = doc.querySelector('wa-transcribe-inline') as HTMLElement;
      shadowButton(first, 'Mostrar mais').click();
      shadowButton(first, 'Mostrar menos').click();

      scrollAwayAndBack(doc, controller);

      const host = doc.querySelector('wa-transcribe-inline') as HTMLElement;
      expect(shadowButton(host, 'Mostrar mais').getAttribute('aria-expanded')).toBe('false');
    });

    it('does not carry the expansion into another chat or onto a different text', () => {
      const texts = new Map([['ROW1', longText]]);
      const { doc, controller } = setup(texts);
      controller.sync(chatA, audioRows(doc));
      shadowButton(doc.querySelector('wa-transcribe-inline') as HTMLElement, 'Mostrar mais').click();

      // Another conversation: the memory is dropped.
      scrollAwayAndBack(doc, controller, { chatId: 'b', title: 'Beto', isGroup: false });
      expect(
        shadowButton(doc.querySelector('wa-transcribe-inline') as HTMLElement, 'Mostrar mais').getAttribute('aria-expanded'),
      ).toBe('false');

      // The same id with a different transcript does not inherit the old expansion.
      const { doc: doc2, controller: controller2 } = setup(texts);
      controller2.sync(chatA, audioRows(doc2));
      shadowButton(doc2.querySelector('wa-transcribe-inline') as HTMLElement, 'Mostrar mais').click();
      texts.set('ROW1', `${longText}\nUma linha a mais.`);
      scrollAwayAndBack(doc2, controller2);
      expect(
        shadowButton(doc2.querySelector('wa-transcribe-inline') as HTMLElement, 'Mostrar mais').getAttribute('aria-expanded'),
      ).toBe('false');
    });
  });

  it('asks for confirmation in fallback mode instead of playing anything', () => {
    const doc = docWithRow('ABC');
    const onRequest = vi.fn();
    const onConfirm = vi.fn();
    const controller = new InlineUiController(
      doc,
      {
        onRequest,
        onFallbackConfirmed: onConfirm,
        onCopy: vi.fn(),
        stateFor: () => null,
      },
      true,
    );
    controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(doc));
    const host = doc.querySelector('wa-transcribe-inline')!;
    shadowButton(host, 'Transcrever').click();
    expect(onRequest).not.toHaveBeenCalled();
    const hint = host.shadowRoot!.querySelector('.hint');
    expect(hint?.textContent).toContain('marca como ouvida');
    shadowButton(host, 'Transcrever mesmo assim').click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('removes hosts for rows that left the DOM', () => {
    const doc = docWithRow('ABC');
    const controller = new InlineUiController(
      doc,
      {
        onRequest: vi.fn(),
        onFallbackConfirmed: vi.fn(),
        onCopy: vi.fn(),
        stateFor: () => null,
      },
      false,
    );
    controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(doc));
    expect(doc.querySelectorAll('wa-transcribe-inline')).toHaveLength(1);
    doc.querySelector('[role="row"]')!.remove();
    controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(doc));
    expect(doc.querySelectorAll('wa-transcribe-inline')).toHaveLength(0);
  });

  it('mounts inside the painted bubble, including tailed bubbles with one square corner', () => {
    document.body.innerHTML = `
      <div id="main"><div role="row" data-id="TAIL">
        <div id="bubble" style="background-color: rgb(36, 38, 38); border-radius: 0 7.5px 7.5px 7.5px">
          <div role="slider" aria-valuemax="30" aria-valuetext="0:00 / 0:30"></div>
          <button aria-label="Reproduzir"></button>
        </div>
      </div></div>`;
    const bubble = document.getElementById('bubble') as HTMLElement;
    const row = document.querySelector('[role="row"]') as HTMLElement;
    expect(bubbleOf(row)).toBe(bubble);

    const controller = new InlineUiController(
      document,
      {
        onRequest: vi.fn(),
        onFallbackConfirmed: vi.fn(),
        onCopy: vi.fn(),
        stateFor: () => null,
      },
      false,
    );
    controller.sync({ chatId: 'c', title: 'Ana', isGroup: false }, audioRows(document));
    expect(bubble.querySelector('wa-transcribe-inline')).not.toBeNull();
    expect(row.querySelectorAll('wa-transcribe-inline')).toHaveLength(1);
  });
});
