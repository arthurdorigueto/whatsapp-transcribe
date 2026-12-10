// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  audioRows,
  chatTitle,
  dataIdOf,
  describeRow,
  durationFromRow,
  isAudioRow,
  parseDuration,
  rowForDataId,
  visibleMessageIds,
  voiceRefFor,
} from './dom';
import {
  REAL_HEADER,
  REAL_MESSAGE_ID,
  REAL_VOICE_ROW,
  REAL_VOICE_ROW_OUTGOING,
  REAL_VOICE_ROW_WITH_QUOTE,
} from './fixtures/real-dom';

function mount(html: string): Document {
  document.body.innerHTML = html;
  return document;
}

const ROW = (id: string, extra = '') => `
  <div role="row" data-id="${id}">
    <div role="slider" aria-valuemax="100" aria-valuetext="0:03 / 0:34"></div>
    <button aria-label="Reproduzir mensagem de voz" data-icon="audio-play"></button>
    <span data-pre-plain-text="[10:21, 05/02/2025] Ana:">${extra}</span>
    <span>0:34</span>
  </div>`;

describe('dom reading', () => {
  it('parses WhatsApp duration strings', () => {
    expect(parseDuration('0:03 / 0:34')).toBe(34_000);
    expect(parseDuration('1:02:03')).toBe(3_723_000);
    expect(parseDuration('sem tempo')).toBeNull();
  });

  it('finds audio rows by capability and reads the bare data-id', () => {
    const doc = mount(`
      <div id="main">
        <header><span data-testid="conversation-info-header-chat-title" title="Ana">Ana</span></header>
        ${ROW('ABC123')}
        <div role="row" data-id="TEXT1"><span>só texto</span></div>
      </div>`);
    const rows = audioRows(doc);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dataId).toBe('ABC123');
    expect(rows[0]?.durationMs).toBe(34_000);
    expect(rows[0]?.senderName).toBe('Ana');
    expect(rows[0]?.sentAt).toBe(new Date(2025, 1, 5, 10, 21).toISOString());
    expect(rows[0]?.outgoing).toBe(false);
    expect(chatTitle(doc)).toBe('Ana');
    expect(visibleMessageIds(doc)).toEqual(['ABC123', 'TEXT1']);
    expect(rowForDataId(doc, 'ABC123')).not.toBeNull();
  });

  it('ignores rows with neither a play control nor a duration', () => {
    const doc = mount('<div id="main"><div role="row" data-id="X"><div role="slider"></div></div></div>');
    const row = doc.querySelector<HTMLElement>('[role="row"]');
    expect(row).not.toBeNull();
    expect(isAudioRow(row as HTMLElement)).toBe(false);
    expect(audioRows(doc)).toEqual([]);
  });

  it('builds a ref with nullable metadata', () => {
    const doc = mount('<div id="main">' + ROW('HASH') + '</div>');
    const row = audioRows(doc)[0];
    expect(row).toBeDefined();
    const ref = voiceRefFor(row!, { chatId: '123@c.us', title: 'Ana', isGroup: false });
    expect(ref).toMatchObject({
      chatId: '123@c.us',
      messageId: 'HASH',
      chatTitle: 'Ana',
      durationMs: 34_000,
      outgoing: false,
    });
  });

  it('falls back to the biggest time label', () => {
    const doc = mount('<div id="main"><div role="row" data-id="A"><div role="slider"></div><button aria-label="Play"></button><span>1:12</span></div></div>');
    expect(durationFromRow(doc.querySelector<HTMLElement>('[role="row"]')!)).toBe(72_000);
  });
});

describe('real WhatsApp DOM (data-id on a descendant of role="row")', () => {
  function mountReal(rows = REAL_VOICE_ROW): Document {
    document.body.innerHTML = `<div id="main">${REAL_HEADER}${rows}</div>`;
    return document;
  }

  it('finds the voice row and its id below the row element', () => {
    const doc = mountReal();
    const rows = audioRows(doc);

    expect(rows).toHaveLength(1);
    const audio = rows[0];
    expect(audio).toBeDefined();
    expect(audio?.dataId).toBe(REAL_MESSAGE_ID);
    // The capture: `role="row"` does not carry the id; a descendant does.
    expect(audio?.row.getAttribute('role')).toBe('row');
    expect(audio?.row.hasAttribute('data-id')).toBe(false);
    expect(audio?.row.querySelector(`[data-id="${REAL_MESSAGE_ID}"]`)).not.toBeNull();
    expect(audio?.durationMs).toBe(3_000);
    // No `data-pre-plain-text` on real PTT messages: the sender is unknown.
    expect(audio?.senderName).toBeNull();
    expect(audio?.sentAt).toBeNull();
    // No tick label and no `Você:` prefix: this capture is an incoming note.
    expect(audio?.outgoing).toBe(false);
    expect(rowForDataId(doc, REAL_MESSAGE_ID)).toBe(audio?.row);
  });

  it('reads an outgoing voice row from the tick aria-label', () => {
    const doc = mountReal(REAL_VOICE_ROW_OUTGOING);
    const audio = audioRows(doc)[0];
    expect(audio?.dataId).toBe(REAL_MESSAGE_ID);
    expect(audio?.outgoing).toBe(true);
  });

  it('reads direction from the aria-labels, not from metadata or layout', () => {
    const labels = (...values: string[]): string =>
      `<div role="row" data-id="R1" data-testid="msg-container">
        ${values.map((value) => `<span aria-label="${value}"></span>`).join('')}
        <div role="slider" aria-valuetext="0:00/0:03"></div>
        <button aria-label="Reproduzir mensagem de voz"></button>
      </div>`;
    const describe = (html: string): boolean | undefined =>
      audioRows(mount(`<div id="main">${html}</div>`))[0]?.outgoing;

    // WhatsApp pads the status label with spaces; matching is trimmed + whole.
    for (const status of [' Lida ', ' Entregue ', ' Enviada ', ' Pendente ', ' Read ', ' Delivered ', ' Sent ', ' Pending ', 'lida']) {
      expect(describe(labels(status))).toBe(true);
    }
    // A sender prefix of `Você:` / `You:` only counts as the first label.
    expect(describe(labels('Você:', 'Mensagem de voz'))).toBe(true);
    expect(describe(labels('You:', 'Mensagem de voz'))).toBe(true);
    // An incoming group note has the sender's name as its first label.
    expect(describe(labels('Ana ❤️‍🔥:', 'Mensagem de voz'))).toBe(false);
    expect(describe(labels('Mensagem de voz'))).toBe(false);
    // `Você:` in the middle of the row is somebody else's text, not a status.
    expect(describe(labels('Mensagem de voz', 'Você:'))).toBe(false);
  });

  it('reads the header title as the DOM renders it (emoji is an <img>)', () => {
    const doc = mountReal();
    expect(chatTitle(doc)).toBe('Ana');
    expect(visibleMessageIds(doc)).toEqual([REAL_MESSAGE_ID]);
  });

  it('resolves the id from the row element itself, for the touch path', () => {
    const doc = mountReal();
    const row = doc.querySelector<HTMLElement>('[role="row"]');
    expect(row).not.toBeNull();
    expect(dataIdOf(row)).toBe(REAL_MESSAGE_ID);
    // `InlineLayer.touch()` describes a row it only knows as an element.
    expect(describeRow(row as HTMLElement, 'Ana')?.dataId).toBe(REAL_MESSAGE_ID);
  });

  it('does not treat a quoted message nested in the row as a second voice note', () => {
    const doc = mountReal(REAL_VOICE_ROW_WITH_QUOTE);
    const rows = audioRows(doc);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dataId).toBe(REAL_MESSAGE_ID);

    const row = doc.querySelector<HTMLElement>('[role="row"]');
    expect(describeRow(row as HTMLElement, 'Ana', 'QUOTED00SYNTHETIC000000000000000')).toBeNull();
  });
});
