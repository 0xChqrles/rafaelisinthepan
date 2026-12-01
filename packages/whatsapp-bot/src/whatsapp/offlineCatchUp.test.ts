import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_ASK_EVERY_MS, OFFLINE_BATCH, keepDrainingOffline } from './offlineCatchUp';

function socket() {
  const ws = new EventEmitter();
  const sendNode = vi.fn(async () => {});
  return { ws, sendNode };
}

const offlineStanza = { tag: 'message', attrs: { offline: '1' } };
const liveStanza = { tag: 'message', attrs: {} };

describe('the offline queue is drained to its end, not one batch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('asks for the next batch after every 100 offline stanzas', () => {
    const s = socket();
    keepDrainingOffline(s, () => {});
    s.ws.emit('CB:ib,,offline_preview', {});
    for (let i = 0; i < OFFLINE_BATCH - 1; i += 1) s.ws.emit('frame', offlineStanza);
    s.ws.emit('frame', liveStanza);
    expect(s.sendNode).not.toHaveBeenCalled();
    s.ws.emit('frame', offlineStanza);
    expect(s.sendNode).toHaveBeenCalledTimes(1);
    expect(s.sendNode).toHaveBeenCalledWith({
      tag: 'ib',
      attrs: {},
      content: [{ tag: 'offline_batch', attrs: { count: '100' } }],
    });
  });

  it('asks again every 10 s until the offline node ends the catch-up', () => {
    const s = socket();
    keepDrainingOffline(s, () => {});
    s.ws.emit('CB:ib,,offline_preview', {});
    vi.advanceTimersByTime(OFFLINE_ASK_EVERY_MS * 2);
    expect(s.sendNode).toHaveBeenCalledTimes(2);
    s.ws.emit('CB:ib,,offline', {});
    vi.advanceTimersByTime(OFFLINE_ASK_EVERY_MS * 3);
    for (let i = 0; i < OFFLINE_BATCH; i += 1) s.ws.emit('frame', offlineStanza);
    expect(s.sendNode).toHaveBeenCalledTimes(2);
  });

  it('asks nothing once the socket is gone', () => {
    const s = socket();
    const stop = keepDrainingOffline(s, () => {});
    s.ws.emit('CB:ib,,offline_preview', {});
    stop();
    vi.advanceTimersByTime(OFFLINE_ASK_EVERY_MS * 3);
    expect(s.sendNode).not.toHaveBeenCalled();
  });
});
