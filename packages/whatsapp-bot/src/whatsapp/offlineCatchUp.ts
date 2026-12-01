// WhatsApp's OFFLINE QUEUE comes in batches, and the server sends the next one only when
// asked: everything after it, LIVE MESSAGES INCLUDED, is held until then. Baileys asks for
// ONE batch of 100 on `offline_preview` and never again, so a backlog over 100 (a few hours
// offline in busy groups) leaves the socket connected and deaf. This keeps asking until the
// `offline` node marks the end: after every 100 offline stanzas, and every 10 s while the
// end has not come. The library's own fix is WhiskeySockets/Baileys#2926; this file goes
// when a release carries it.
import type { BinaryNode } from 'baileys';

export const OFFLINE_BATCH = 100;
export const OFFLINE_ASK_EVERY_MS = 10_000;

interface FrameSource {
  on(event: string, listener: (frame: BinaryNode | Uint8Array) => void): unknown;
}

export interface OfflineSocket {
  ws: FrameSource;
  sendNode(node: BinaryNode): Promise<void>;
}

/** Wires the catch-up onto a fresh socket; returns `stop`, called when the socket closes. */
export function keepDrainingOffline(socket: OfflineSocket, onAskFailed: (error: Error) => void): () => void {
  let stanzas = 0;
  let done = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    done = true;
    clearInterval(timer);
  };
  const ask = () => {
    if (done) return;
    stanzas = 0;
    socket
      .sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH) } }] })
      .catch((error: Error) => onAskFailed(error));
  };

  socket.ws.on('frame', (frame) => {
    if (done || frame instanceof Uint8Array || frame.attrs?.offline === undefined) return;
    stanzas += 1;
    if (stanzas >= OFFLINE_BATCH) ask();
  });
  // Baileys sends the first request on the preview itself; this only keeps the timer.
  socket.ws.on('CB:ib,,offline_preview', () => {
    if (done) return;
    clearInterval(timer);
    timer = setInterval(ask, OFFLINE_ASK_EVERY_MS);
  });
  socket.ws.on('CB:ib,,offline', stop);
  return stop;
}
