// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  audioRows,
  chatTitle,
  durationFromRow,
  isAudioRow,
  parseDuration,
  rowForDataId,
  visibleMessageIds,
  voiceRefFor,
} from './dom';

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
