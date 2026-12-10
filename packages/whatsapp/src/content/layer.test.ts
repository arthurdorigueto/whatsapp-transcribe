// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InlineTranscriptState, ModelId } from '@whatsapp-transcribe/core';
import type { ChatIdentity } from '../page/idb';
import { audioRows, bubbleOf } from './dom';
import { InlineLayer, type InlineLayerCallbacks } from './layer';
import { InlineNote } from './note';
import { REAL_HEADER, REAL_MESSAGE_ID, REAL_VOICE_ROW } from './fixtures/real-dom';

const CHAT: ChatIdentity = { chatId: '123@c.us', title: 'Ana', isGroup: false };
const HOST = 'wa-transcribe-inline';
const BUBBLE_STYLE = 'background-color: rgb(255, 255, 255); border-radius: 8px';

function done(text: string): InlineTranscriptState {
  return {
    status: 'done',
    text,
    language: 'pt',
    modelId: 'cohere-transcribe-2.0-nano' as ModelId,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

/** A row shaped like the ones WhatsApp renders: row > bubble > slider + play. */
function rowHtml(dataId: string): string {
  return `
    <div role="row" data-id="${dataId}">
      <div class="bubble" style="${BUBBLE_STYLE}">
        <span data-pre-plain-text="[10:00, 01/01/2026] Ana: "></span>
        <div role="slider" aria-valuemax="3" aria-valuetext="0:03"></div>
        <button aria-label="Reproduzir mensagem de voz"></button>
      </div>
    </div>`;
}

function installPage(dataIds: readonly string[] = ['AAA']): HTMLElement {
  document.body.innerHTML = `
    <div id="main">
      <header><span data-testid="conversation-info-header-chat-title" title="Ana">Ana</span></header>
      <div id="scroller">${dataIds.map(rowHtml).join('')}</div>
    </div>`;
  const scroller = document.getElementById('scroller');
  if (scroller === null) throw new Error('fixture has no scroller');
  return scroller;
}

function rowOf(dataId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-id="${dataId}"]`);
  if (row === null) throw new Error(`no row ${dataId}`);
  return row;
}

function hostIn(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>(HOST);
}

function textIn(row: HTMLElement): string | null {
  const host = hostIn(row);
  return host?.shadowRoot?.querySelector('.text')?.textContent ?? null;
}

function layers(states = new Map<string, InlineTranscriptState>()) {
  const callbacks: InlineLayerCallbacks = {
    stateFor: (messageId) => states.get(messageId) ?? null,
    onRequest: vi.fn(),
    onFallbackConfirmed: vi.fn(),
    onCopy: vi.fn(),
  };
  const layer = new InlineLayer(document, {
    callbacks,
    scroller: () => document.getElementById('scroller'),
    nativeAnchoring: false,
  });
  return { layer, states, callbacks };
}

/** Fake layout for jsdom: scroll metrics plus rects, which jsdom never computes. */
function fakeLayout(
  scroller: HTMLElement,
  initial: { height: number; client: number; top: number },
): { state: { height: number; top: number } } {
  const state = { height: initial.height, top: initial.top };
  Object.defineProperty(scroller, 'scrollHeight', {
    configurable: true,
    get: () => state.height,
  });
  Object.defineProperty(scroller, 'clientHeight', {
    configurable: true,
    get: () => initial.client,
  });
  scroller.getBoundingClientRect = () =>
    ({ top: 0, bottom: initial.client, height: initial.client, left: 0 }) as DOMRect;
  for (const row of document.querySelectorAll<HTMLElement>('[data-id]')) {
    row.getBoundingClientRect = () =>
      ({ top: state.top, bottom: state.top + 50, height: 50, left: 0 }) as DOMRect;
  }
  return { state };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('InlineLayer.reconcile', () => {
  it('paints a row that already has a stored transcript on the very first pass', () => {
    installPage();
    const { layer } = layers(new Map([['AAA', done('já transcrito')]]));
    layer.reconcile(audioRows(document), CHAT);

    const row = rowOf('AAA');
    expect(textIn(row)).toBe('já transcrito');
    expect(hostIn(row)?.parentElement?.className).toBe('bubble');
    expect(layer.refs()).toHaveLength(1);
  });

  it('attaches to the bubble, not to the row', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    expect(hostIn(rowOf('AAA'))?.parentElement?.className).toBe('bubble');
  });

  it('is idempotent: a second reconcile leaves the same nodes in place', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    const host = hostIn(rowOf('AAA'));
    layer.reconcile(audioRows(document), CHAT);
    layer.reconcile(audioRows(document), CHAT);
    expect(hostIn(rowOf('AAA'))).toBe(host);
    expect(document.querySelectorAll(HOST)).toHaveLength(1);
  });

  it('re-attaches immediately when React throws the host away', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    const bubble = rowOf('AAA').querySelector('.bubble');
    bubble?.replaceChildren(...[...(bubble.children as unknown as HTMLElement[])].filter((n) => n.nodeName.toLowerCase() !== HOST));
    expect(hostIn(rowOf('AAA'))).toBeNull();

    layer.reconcile(audioRows(document), CHAT);
    expect(hostIn(rowOf('AAA'))).not.toBeNull();
    expect(document.querySelectorAll(HOST)).toHaveLength(1);
  });

  it('drops notes whose row unmounted, keeping expansion memory per message', () => {
    installPage();
    const { layer } = layers(new Map([['AAA', done('linha '.repeat(200))]]));
    layer.reconcile(audioRows(document), CHAT);

    const host = hostIn(rowOf('AAA')) as HTMLElement;
    const more = [...(host.shadowRoot?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Mostrar mais',
    );
    expect(more).toBeDefined();
    more?.click();

    rowOf('AAA').remove();
    layer.prune();
    expect(layer.refs()).toHaveLength(0);

    const scroller = document.getElementById('scroller') as HTMLElement;
    scroller.innerHTML = rowHtml('AAA');
    layer.reconcile(audioRows(document), CHAT);
    const text = hostIn(rowOf('AAA'))?.shadowRoot?.querySelector('.text');
    expect(text?.classList.contains('text--collapsed')).toBe(false);
  });
});

describe('InlineLayer.touch', () => {
  it('adopts a row that mounted after the last reconcile', () => {
    installPage(['AAA']);
    const { layer, states } = layers(new Map([['BBB', done('novo')]]));
    layer.reconcile(audioRows(document), CHAT);

    const scroller = document.getElementById('scroller') as HTMLElement;
    scroller.insertAdjacentHTML('beforeend', rowHtml('BBB'));
    expect(layer.touch(rowOf('BBB'), CHAT)).toBe(true);

    expect(textIn(rowOf('BBB'))).toBe('novo');
    expect(states.size).toBe(1);
    expect(layer.refs().map((ref) => ref.messageId)).toContain('BBB');
  });

  it('follows React when it replaces the row node under the same data-id', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);

    const old = rowOf('AAA');
    const fresh = document.createElement('div');
    fresh.innerHTML = rowHtml('AAA');
    const replacement = fresh.firstElementChild as HTMLElement;
    old.replaceWith(replacement);

    expect(layer.touch(replacement, CHAT)).toBe(true);
    expect(hostIn(replacement)).not.toBeNull();
    expect(document.querySelectorAll(HOST)).toHaveLength(1);
    expect(layer.refs()).toHaveLength(1);
  });

  it('collapses a row reused for a non-audio message instead of leaving a stale box', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);

    const row = rowOf('AAA');
    row.querySelector('[role="slider"]')?.remove();
    expect(layer.touch(row, CHAT)).toBe(false);
    expect(layer.refs()).toHaveLength(0);
    expect(document.querySelectorAll(HOST)).toHaveLength(0);
  });

  it('ignores nodes that are not messages', () => {
    installPage();
    const { layer } = layers();
    const stray = document.createElement('div');
    document.body.append(stray);
    expect(layer.touch(stray, CHAT)).toBe(false);
  });

  it('adopts a row that only later becomes a voice note, in the same task', () => {
    installPage();
    // The row mounts as a text message; WhatsApp mounts the player afterwards.
    rowOf('AAA').querySelector('[role="slider"]')?.remove();
    rowOf('AAA').querySelector('button')?.remove();

    const { layer } = layers(new Map([['AAA', done('texto')]]));
    layer.reconcile(audioRows(document), CHAT);
    expect(hostIn(rowOf('AAA'))).toBeNull();

    const bubble = rowOf('AAA').querySelector('.bubble') as HTMLElement;
    bubble.insertAdjacentHTML(
      'beforeend',
      '<div role="slider" aria-valuemax="3"></div><button aria-label="Reproduzir mensagem de voz"></button>',
    );

    // No debounce, no async wait: touch() in the mutation's own task.
    expect(layer.touch(bubble, CHAT)).toBe(true);
    expect(textIn(rowOf('AAA'))).toBe('texto');
  });
});

describe('InlineLayer.applyState', () => {
  it('turns the trigger into the transcript when the state arrives', () => {
    installPage();
    const { layer, states } = layers();
    layer.reconcile(audioRows(document), CHAT);
    const host = hostIn(rowOf('AAA')) as HTMLElement;
    expect(host.shadowRoot?.querySelector('.dock')).not.toBeNull();
    expect(host.shadowRoot?.querySelector('.trigger')).not.toBeNull();

    states.set('AAA', done('chegou'));
    layer.applyState('AAA');
    expect(textIn(rowOf('AAA'))).toBe('chegou');
  });

  it('does nothing for a note that is not mounted', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    expect(() => layer.applyState('ZZZ')).not.toThrow();
  });
});

describe('InlineLayer scroll stability', () => {
  function layerWith(
    scroller: HTMLElement,
    stateFor: InlineLayerCallbacks['stateFor'],
    nativeAnchoring = false,
  ): InlineLayer {
    return new InlineLayer(document, {
      callbacks: { stateFor, onRequest: vi.fn(), onFallbackConfirmed: vi.fn(), onCopy: vi.fn() },
      scroller: () => scroller,
      nativeAnchoring,
    });
  }

  /** Records every scrollTop write, so we can assert on corrections, not just values. */
  function trackScroll(scroller: HTMLElement, initial: number): { value: number; writes: number[] } {
    const tracked = { value: initial, writes: [] as number[] };
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => tracked.value,
      set: (value: number) => {
        tracked.writes.push(value);
        tracked.value = value;
      },
    });
    return tracked;
  }

  it('keeps the newest message in place when the reader is pinned to the bottom', () => {
    const scroller = installPage();
    const layout = fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    let current: InlineTranscriptState | null = null;
    const layer = layerWith(scroller, () => current);
    layer.reconcile(audioRows(document), CHAT);
    const tracked = trackScroll(scroller, 600);

    // The real page grows the bubble when the note's DOM is written: between
    // the anchor sample (taken before the write) and the correction.
    const render = InlineNote.prototype.render;
    const spy = vi
      .spyOn(InlineNote.prototype, 'render')
      .mockImplementation(function (
        this: InlineNote,
        state: InlineTranscriptState | null,
        expanded: boolean,
      ): boolean {
        const result = render.call(this, state, expanded);
        layout.state.height = 1200;
        return result;
      });

    current = done('cresceu');
    layer.applyState('AAA');
    spy.mockRestore();

    expect(tracked.writes).toEqual([800]);
  });

  it('corrects the reading position by the drift, in a single write', () => {
    const scroller = installPage();
    const layout = fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    layout.state.top = 100;
    let current: InlineTranscriptState | null = null;
    const layer = layerWith(scroller, () => current);
    layer.reconcile(audioRows(document), CHAT);
    const tracked = trackScroll(scroller, 300);

    // The message the user is reading moves down while we write.
    const render = InlineNote.prototype.render;
    const spy = vi
      .spyOn(InlineNote.prototype, 'render')
      .mockImplementation(function (
        this: InlineNote,
        state: InlineTranscriptState | null,
        expanded: boolean,
      ): boolean {
        const result = render.call(this, state, expanded);
        layout.state.top = 130;
        return result;
      });

    current = done('cresceu');
    layer.applyState('AAA');
    spy.mockRestore();

    expect(tracked.writes).toEqual([330]);
  });

  it('never samples the scroll position for writes that cannot resize a row', () => {
    const scroller = installPage();
    fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    const states = new Map<string, InlineTranscriptState>();
    const layer = layerWith(scroller, (id) => states.get(id) ?? null);
    const rect = vi.spyOn(scroller, 'getBoundingClientRect');

    // Mounting idle chips: zero height, so zero layout reads.
    layer.reconcile(audioRows(document), CHAT);
    expect(rect).not.toHaveBeenCalled();

    // Idle -> pending: still zero height.
    states.set('AAA', { status: 'pending' });
    layer.applyState('AAA');
    expect(rect).not.toHaveBeenCalled();

    // Pending -> done: this one can resize, so it must be bracketed.
    states.set('AAA', done('chegou'));
    layer.applyState('AAA');
    expect(rect).toHaveBeenCalled();
  });

  it('does not touch scrollTop when nothing moved', () => {
    const scroller = installPage();
    const states = new Map<string, InlineTranscriptState>();
    const layer = layerWith(scroller, (id) => states.get(id) ?? null);
    fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    layer.reconcile(audioRows(document), CHAT);
    const tracked = trackScroll(scroller, 300);

    states.set('AAA', done('texto'));
    layer.applyState('AAA');

    expect(tracked.writes).toEqual([]);
    expect(tracked.value).toBe(300);
  });

  it('leaves the correction to the browser when native anchoring is available', () => {
    const scroller = installPage();
    const layout = fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    layout.state.top = -50;
    const layer = layerWith(scroller, () => done('cresceu'), true);
    layer.reconcile(audioRows(document), CHAT);
    const tracked = trackScroll(scroller, 300);

    layout.state.top = -20;
    layer.refresh();

    expect(tracked.writes).toEqual([]);
  });

  it('detects native anchoring once per scroller and caches the answer', () => {
    const scroller = installPage();
    const layout = fakeLayout(scroller, { height: 1000, client: 400, top: 0 });
    layout.state.top = 100;
    const previousCss = Object.getOwnPropertyDescriptor(window, 'CSS');
    Object.defineProperty(window, 'CSS', {
      configurable: true,
      value: { supports: () => true },
    });
    const computed = vi.spyOn(window, 'getComputedStyle');
    const states = new Map<string, InlineTranscriptState>();
    const layer = new InlineLayer(document, {
      callbacks: {
        stateFor: (id) => states.get(id) ?? null,
        onRequest: vi.fn(),
        onFallbackConfirmed: vi.fn(),
        onCopy: vi.fn(),
      },
      scroller: () => scroller,
    });

    try {
      layer.reconcile(audioRows(document), CHAT);
      const tracked = trackScroll(scroller, 300);

      states.set('AAA', done('um'));
      layer.applyState('AAA');
      const reads = computed.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      expect(tracked.writes).toEqual([]);

      layout.state.top = 130;
      states.set('AAA', done('dois'));
      layer.applyState('AAA');
      // Cached: no second style read, and still no manual scrollTop write.
      expect(computed.mock.calls.length).toBe(reads);
      expect(tracked.writes).toEqual([]);
    } finally {
      computed.mockRestore();
      if (previousCss === undefined) delete (window as unknown as { CSS?: unknown }).CSS;
      else Object.defineProperty(window, 'CSS', previousCss);
    }
  });
});
describe('InlineLayer theme and teardown', () => {
  it('re-attaches into a fresh bubble when WhatsApp re-renders the row', () => {
    installPage();
    const { layer } = layers(new Map([['AAA', done('texto')]]));
    layer.reconcile(audioRows(document), CHAT);
    const firstBubble = rowOf('AAA').querySelector('.bubble');
    expect(hostIn(rowOf('AAA'))?.parentElement).toBe(firstBubble);

    // React swaps the row's content: new bubble element, same data-id.
    rowOf('AAA').innerHTML = `
      <div class="bubble" style="${BUBBLE_STYLE}"><div role="slider" aria-valuemax="3"></div>
      <button aria-label="Reproduzir mensagem de voz"></button></div>`;
    layer.reconcile(audioRows(document), CHAT);

    const secondBubble = rowOf('AAA').querySelector('.bubble');
    expect(secondBubble).not.toBe(firstBubble);
    expect(hostIn(rowOf('AAA'))?.parentElement).toBe(secondBubble);
    expect(textIn(rowOf('AAA'))).toBe('texto');
  });

  it('repaints the notes in place when WhatsApp flips to dark mode', () => {
    installPage();
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    const host = hostIn(rowOf('AAA')) as HTMLElement;
    expect(host.dataset.theme).toBe('light');

    document.body.classList.add('dark');
    layer.syncTheme();
    expect(hostIn(rowOf('AAA'))?.dataset.theme).toBe('dark');
    // Theme changes are a dataset flip: the host (and its shadow DOM) survives.
    expect(hostIn(rowOf('AAA'))).toBe(host);
    document.body.classList.remove('dark');
  });

  it('clears every host on destroy', () => {
    installPage(['AAA', 'BBB']);
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    expect(document.querySelectorAll(HOST)).toHaveLength(2);
    layer.destroy();
    expect(document.querySelectorAll(HOST)).toHaveLength(0);
    expect(layer.refs()).toHaveLength(0);
  });

  it('returns refs in document order', () => {
    installPage(['BBB', 'AAA']);
    const { layer } = layers();
    layer.reconcile(audioRows(document), CHAT);
    expect(layer.refs().map((ref) => ref.messageId)).toEqual(['BBB', 'AAA']);
    expect(layer.refs()[0]?.chatId).toBe('123@c.us');
  });
});

describe('InlineLayer on the real WhatsApp row shape', () => {
  /** Real capture: `data-id` lives on a descendant of `div[role="row"]`. */
  function installRealPage(): HTMLElement {
    document.body.innerHTML = `
      <div id="main">
        ${REAL_HEADER}
        <div id="scroller">${REAL_VOICE_ROW}</div>
      </div>`;
    const row = document.querySelector<HTMLElement>('[role="row"]');
    if (row === null) throw new Error('fixture has no row');
    return row;
  }

  it('keeps one note across reconciles and prunes by the descendant id', () => {
    const row = installRealPage();
    const { layer } = layers(new Map([[REAL_MESSAGE_ID, done('transcrição real')]]));

    layer.reconcile(audioRows(document), CHAT);
    expect(layer.refs()).toHaveLength(1);
    expect(layer.refs()[0]?.messageId).toBe(REAL_MESSAGE_ID);
    expect(textIn(row)).toBe('transcrição real');

    // `dataIdOf(binding.row)` must find the id on the descendant, otherwise the
    // next pass would drop the binding as stale.
    layer.reconcile(audioRows(document), CHAT);
    expect(layer.refs()).toHaveLength(1);
    layer.prune();
    expect(layer.refs()).toHaveLength(1);
    expect(textIn(row)).toBe('transcrição real');
    expect(document.querySelectorAll(HOST)).toHaveLength(1);
  });

  it('mounts through touch() when the added node is the role="row" element', () => {
    const row = installRealPage();
    const { layer } = layers(new Map([[REAL_MESSAGE_ID, done('via mutação')]]));

    // A mounted row arrives as `div[role="row"]`; the id is inside it.
    expect(layer.touch(row, CHAT)).toBe(true);
    expect(layer.refs()).toHaveLength(1);
    expect(textIn(row)).toBe('via mutação');
  });

  it('attaches to the closest painted, rounded ancestor instead of the row', () => {
    installRealPage();
    const row = document.querySelector<HTMLElement>('[role="row"]') as HTMLElement;
    const container = row.querySelector<HTMLElement>('[data-testid="msg-container"]') as HTMLElement;

    // jsdom has no layout: make exactly one ancestor report a bubble paint.
    const real = window.getComputedStyle.bind(window);
    const plain = {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      borderTopLeftRadius: '0px',
      borderTopRightRadius: '0px',
      borderBottomLeftRadius: '0px',
      borderBottomRightRadius: '0px',
      overflowAnchor: 'auto',
    } as unknown as CSSStyleDeclaration;
    const bubble = {
      ...plain,
      backgroundColor: 'rgb(255, 255, 255)',
      borderTopLeftRadius: '8px',
      borderTopRightRadius: '8px',
      borderBottomLeftRadius: '8px',
      borderBottomRightRadius: '8px',
    } as unknown as CSSStyleDeclaration;
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element) => {
      if (element === container) return bubble;
      // Keep jsdom's own answers for everything else (font, display, …).
      return real(element as HTMLElement);
    });

    try {
      expect(bubbleOf(row)).toBe(container);

      const { layer } = layers();
      layer.reconcile(audioRows(document), CHAT);
      expect(hostIn(row)?.parentElement).toBe(container);
    } finally {
      spy.mockRestore();
    }
  });
});