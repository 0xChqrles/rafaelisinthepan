import { describe, expect, it, vi } from 'vitest';
import { dayNumber, encodeResult } from '@whippin/shared';
import { GroupRegistry, parseGroupConfig } from '../config/groupConfig';
import { createLog } from '../log';
import type { OutboundCommand } from '../outbound/commands';
import { memoryDeclarationStore } from './declarations';
import { SHARER_BUDGET_MS, createIngest } from './ingest';
import { memoryLeaderStore } from './leader';
import type { InboundMessage } from './message';

const GROUP = '120363000000000001@g.us';
const DAY = dayNumber('2026-09-03');
const ORIGIN = 'https://whippin.ai';

function registry(over: Record<string, unknown> = {}) {
  return new GroupRegistry([
    parseGroupConfig('g.json', {
      id: GROUP,
      name: 'g',
      language: 'fr',
      enabled: true,
      timezone: 'Europe/Paris', podium: { enabled: true, time: '22:00' },
      chat: { enabled: false },
      names: { '33600000000@s.whatsapp.net': 'Zou' },
      ...over,
    }),
  ]);
}

function token(score: number, lang = 'fr', capped = false, day = DAY): string {
  return encodeResult({
    lang,
    dayNumber: day,
    score,
    trajectory: Array.from({ length: score }, (_, i) => Math.round(((i + 1) / score) * 100)),
    solvedAt: capped ? [] : [score],
    capped,
  });
}

// Ingest stamps `receivedAt` from this clock, once per call: a real second delivery is a
// later instant, and two calls in one test must not look like one call's own retry.
function clock() {
  let t = 0;
  return () => new Date((t += 1_000));
}

function message(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    group: GROUP,
    id: 'M1',
    sender: '33612345678@s.whatsapp.net',
    participant: '33612345678@s.whatsapp.net',
    senderName: 'Gab',
    text: `gg ${ORIGIN}/s/${token(7)}`,
    timestamp: 1_000,
    fromMe: false,
    mentions: [],
    delivery: 'live',
    ...over,
  };
}

function harness(groups = registry(), over: Partial<Parameters<typeof createIngest>[0]> = {}) {
  const declarations = memoryDeclarationStore();
  const sent: OutboundCommand[] = [];
  const ingest = createIngest({
    groups,
    declarations,
    outbound: { enqueue: async (c) => void sent.push(c) },
    leaders: memoryLeaderStore(),
    siteOrigin: ORIGIN,
    log: createLog('silent'),
    wait: async () => {},
    now: clock(),
    ...over,
  });
  return { ingest, declarations, sent };
}

describe('share ingestion (#236)', () => {
  it('records a live share under the token\'s day and reacts once', async () => {
    const { ingest, declarations, sent } = harness();
    expect(await ingest(message())).toBe('recorded');
    expect(await ingest(message())).toBe('unchanged');
    const rows = await declarations.day(GROUP, DAY);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ score: 7, name: 'Gab', messageId: 'M1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'reaction', id: `ack:${GROUP}:M1`, emoji: '👏' });
  });

  it('uses ONE id for the line and the emoji, so a message is acknowledged once', async () => {
    // Two prefixes would let a message ingested twice send the line on the run where the
    // model answered AND the emoji on the run where it did not: the sent-record dedups by
    // command id, and two ids are two commands.
    const said = harness(registry({ acknowledge: 'say' }), { comment: async () => 'une ligne.' });
    await said.ingest(message());
    const fell = harness(registry({ acknowledge: 'say' }), { comment: async () => null });
    await fell.ingest(message());
    expect(said.sent[0].kind).toBe('message');
    expect(fell.sent[0].kind).toBe('reaction');
    expect(said.sent[0].id).toBe(fell.sent[0].id);
  });

  it('says a line for a CAPPED run too', async () => {
    const comment = vi.fn(async () => 'la phrase a gagné.');
    const capped = `${ORIGIN}/s/${token(500, 'fr', true)}`;
    const { ingest, sent } = harness(registry({ acknowledge: 'say' }), { comment });
    expect(await ingest(message({ text: capped }))).toBe('recorded');
    expect(comment).toHaveBeenCalledWith(
      expect.objectContaining({ id: GROUP }),
      expect.objectContaining({ sender: expect.any(String), dayNumber: DAY }),
    );
    expect(sent[0]).toMatchObject({ kind: 'message', text: 'la phrase a gagné.' });
  });

  it('SAYS a line instead of reacting, quoting the share', async () => {
    const comment = vi.fn(async () => 'Sept coups, honnête.');
    const { ingest, sent } = harness(registry({ acknowledge: 'say' }), { comment });
    expect(await ingest(message())).toBe('recorded');
    // — and WHICH share, so the writer can read the day's board and the player's habit.
    expect(comment).toHaveBeenCalledWith(
      expect.objectContaining({ id: GROUP }),
      expect.objectContaining({ sender: expect.any(String), dayNumber: DAY }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'message',
      id: `ack:${GROUP}:M1`,
      text: 'Sept coups, honnête.',
      // Quotes the share, so which result it is about is never ambiguous in a busy group.
      replyTo: { id: 'M1', participant: '33612345678@s.whatsapp.net' },
    });
  });

  it('hands the line what the player wrote around the share, when the caller has it — and nothing when it has not', async () => {
    // "fais un commentaire gentil" came in the same message as a 64; the line was never shown
    // it (2026-09-14). The caller passes what it remembered, only where the chat is on.
    const comment = vi.fn(async () => 'Voilà, gentil.');
    const { ingest } = harness(registry({ acknowledge: 'say' }), { comment });
    await ingest(message(), 'fais un commentaire gentil');
    expect(comment).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: GROUP }),
      expect.objectContaining({ said: 'fais un commentaire gentil' }),
    );
    const bare = vi.fn(async () => 'Sept.');
    await harness(registry({ acknowledge: 'say' }), { comment: bare }).ingest(message());
    expect(bare).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ said: expect.anything() }));
  });

  it('falls back to the emoji when the line cannot be written — never silence', async () => {
    // The share is already durable; an unavailable model costs the words, not the
    // acknowledgement. Both shapes of "no line" behave the same.
    for (const comment of [vi.fn(async () => null), vi.fn(async () => { throw new Error('502'); })]) {
      const { ingest, sent } = harness(registry({ acknowledge: 'say' }), { comment });
      expect(await ingest(message())).toBe('recorded');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: 'reaction', id: `ack:${GROUP}:M1`, emoji: '👏' });
    }
    // Configured to say, but nothing wired to say it (no model at all): the emoji too.
    const { ingest, sent } = harness(registry({ acknowledge: 'say' }));
    expect(await ingest(message())).toBe('recorded');
    expect(sent[0]).toMatchObject({ kind: 'reaction' });
  });

  it('reports a line as SPOKEN only once it is queued — a refused line was never said', async () => {
    // The caller remembers the line as a turn in the conversation (main.ts). Told before
    // the queue accepted it, a line the queue refused for good would be a message the bot
    // believes it sent and nobody read.
    const spoken = vi.fn();
    const said = harness(registry({ acknowledge: 'say' }), { comment: async () => 'une ligne.', spoken });
    expect(await said.ingest(message())).toBe('recorded');
    // Named with the MESSAGE it answers (#277): the day log files the line under it.
    expect(spoken).toHaveBeenCalledWith(expect.objectContaining({ id: GROUP }), 'une ligne.', expect.objectContaining({ id: 'M1' }));

    const refused = vi.fn();
    const dead = harness(registry({ acknowledge: 'say' }), {
      comment: async () => 'une ligne.',
      spoken: refused,
      outbound: { enqueue: vi.fn().mockRejectedValue(new Error('sqs down')) },
    });
    expect(await dead.ingest(message({ id: 'M2', timestamp: 1_001 }))).toBe('recorded');
    expect(refused).not.toHaveBeenCalled();

    // The emoji is not a turn: nothing to remember about it.
    const emoji = vi.fn();
    const fell = harness(registry({ acknowledge: 'say' }), { comment: async () => null, spoken: emoji });
    expect(await fell.ingest(message({ id: 'M3', timestamp: 1_002 }))).toBe('recorded');
    expect(emoji).not.toHaveBeenCalled();
  });

  it('acknowledges nothing when the group asked for nothing', async () => {
    const comment = vi.fn(async () => 'never');
    const { ingest, declarations, sent } = harness(registry({ acknowledge: 'none' }), { comment });
    expect(await ingest(message())).toBe('recorded');
    // Recorded all the same — the podium does not depend on the acknowledgement.
    expect((await declarations.day(GROUP, DAY))[0].score).toBe(7);
    expect(sent).toEqual([]);
    expect(comment).not.toHaveBeenCalled();
  });

  it('says nothing for a REPLAY, exactly as it reacts to none', async () => {
    const comment = vi.fn(async () => 'x');
    const { ingest, sent } = harness(registry({ acknowledge: 'say' }), { comment });
    expect(await ingest(message({ delivery: 'replay' }))).toBe('recorded');
    expect(sent).toEqual([]);
    expect(comment).not.toHaveBeenCalled();
  });

  it('the reaction names the message key\'s participant, never the player key', async () => {
    // A LID-addressed group: the player is filed under their number, the message key
    // under their LID — and a reaction addressed to the number attaches to nothing.
    const { ingest, declarations, sent } = harness();
    await ingest(message({ participant: '123456789012345@lid' }));
    expect((await declarations.day(GROUP, DAY))[0].sender).toBe('33612345678@s.whatsapp.net');
    expect(sent[0]).toMatchObject({
      kind: 'reaction',
      target: { id: 'M1', participant: '123456789012345@lid' },
    });
  });

  it('a write that committed but lost its answer is still acknowledged on the retry', async () => {
    const declarations = memoryDeclarationStore();
    // The first attempt lands in the store and its response is lost; the retry sends the
    // very same declaration and is refused by its own row.
    const record = vi
      .fn<typeof declarations.record>()
      .mockImplementationOnce(async (d) => {
        await declarations.record(d);
        throw new Error('socket hang up');
      })
      .mockImplementation(declarations.record);
    const sent: OutboundCommand[] = [];
    const ingest = createIngest({
      groups: registry(),
      declarations: { ...declarations, record },
      outbound: { enqueue: async (c) => void sent.push(c) },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await ingest(message())).toBe('recorded');
    expect(record).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'reaction', id: `ack:${GROUP}:M1` });
    // A genuine second delivery, later, is still the no-op it always was.
    expect(await ingest(message())).toBe('unchanged');
    expect(sent).toHaveLength(1);
  });

  it('ignores unconfigured groups, its own messages and plain chatter', async () => {
    const { ingest, sent } = harness();
    expect(await ingest(message({ group: '120363999999999999@g.us' }))).toBe('ignored');
    expect(await ingest(message({ fromMe: true }))).toBe('ignored');
    expect(await ingest(message({ text: 'bonjour' }))).toBe('no_share');
    expect(sent).toEqual([]);
  });

  it("records a share of the OTHER language under its own language, acknowledged, and claims no lead (2026-09-29)", async () => {
    const comment = vi.fn(async () => 'Trois en anglais.');
    const { ingest, declarations, sent } = harness(registry({ acknowledge: 'say', leaderAnnouncements: true }), { comment });
    const zou = { id: 'M0', timestamp: 999, sender: '33600000000@s.whatsapp.net', participant: '33600000000@s.whatsapp.net', senderName: 'Zouzou' };
    expect(await ingest(message({ ...zou, text: `${ORIGIN}/s/${token(5, 'en')}` }))).toBe('recorded');
    expect(await ingest(message({ text: `${ORIGIN}/s/${token(3, 'en')}` }))).toBe('recorded');
    expect((await declarations.day(GROUP, DAY)).map((r) => [r.lang, r.score]).sort()).toEqual([['en', 3], ['en', 5]]);
    expect(comment).toHaveBeenLastCalledWith(expect.objectContaining({ id: GROUP }), expect.objectContaining({ dayNumber: DAY, lang: 'en' }));
    // Two lines, and no "takes the lead" for a 3 that passed Zou's 5: the leader is the
    // group's puzzle's.
    expect(sent.map((c) => (c.kind === 'message' ? c.text : c.kind))).toEqual(['Trois en anglais.', 'Trois en anglais.']);
    // The same player's French result that day is a row of its own, beside the English one.
    expect(await ingest(message({ id: 'M2', timestamp: 1_001, text: `${ORIGIN}/s/${token(7)}` }))).toBe('recorded');
    expect((await declarations.day(GROUP, DAY)).filter((r) => r.sender === message().sender).map((r) => [r.lang, r.score]).sort()).toEqual([['en', 3], ['fr', 7]]);
  });

  it("acknowledges a message carrying both languages for the group's own, even when the other scored better", async () => {
    const { ingest, declarations, sent } = harness();
    const text = `${ORIGIN}/s/${token(3, 'en')} et ${ORIGIN}/s/${token(12)}`;
    expect(await ingest(message({ text }))).toBe('recorded');
    expect(await declarations.day(GROUP, DAY)).toHaveLength(2);
    expect(sent).toEqual([expect.objectContaining({ kind: 'reaction', emoji: '👍' })]);
  });

  it('a replayed share is recorded but never reacted to', async () => {
    const { ingest, sent } = harness();
    expect(await ingest(message({ delivery: 'replay' }))).toBe('recorded');
    expect(sent).toEqual([]);
  });

  it('a LATE share (the bot was away) is recorded, never reacted to nor commented', async () => {
    const comment = vi.fn(async () => 'x');
    const { ingest, sent } = harness(registry({ acknowledge: 'say' }), { comment });
    expect(await ingest(message({ delivery: 'late' }))).toBe('recorded');
    expect(sent).toEqual([]);
    expect(comment).not.toHaveBeenCalled();
  });

  it('reacts ONCE per message, for the best result that message carried', async () => {
    const { ingest, sent } = harness();
    const text = `${ORIGIN}/s/${token(9)} et hier ${ORIGIN}/s/${token(3, 'fr', false, DAY - 1)}`;
    expect(await ingest(message({ text }))).toBe('recorded');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'reaction', id: `ack:${GROUP}:M1`, emoji: '💯' });
  });

  it('a REPLAY moves the leader row, so a later live share cannot claim a lead it lacks', async () => {
    const { ingest, sent } = harness(registry({ leaderAnnouncements: true, acknowledge: 'none' }));
    // Replayed history: recorded, and deliberately not announced…
    expect(await ingest(message({ id: 'M1', text: `${ORIGIN}/s/${token(3)}`, delivery: 'replay' }))).toBe(
      'recorded',
    );
    expect(sent).toEqual([]);
    // …but it counts: 5 is behind that 3 and takes no lead.
    await ingest(
      message({
        id: 'M2',
        timestamp: 1_001,
        sender: '33600000000@s.whatsapp.net',
        senderName: 'Zouzou',
        text: `${ORIGIN}/s/${token(5)}`,
      }),
    );
    expect(sent).toEqual([]);
    // A real lead over the replayed one still is.
    await ingest(
      message({
        id: 'M3',
        timestamp: 1_002,
        sender: '33600000000@s.whatsapp.net',
        senderName: 'Zouzou',
        text: `${ORIGIN}/s/${token(2)}`,
      }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'message', text: 'Zou prend la tête avec 2.' });
  });

  it('re-sharing the SAME token in a new message changes nothing: no row change, no reaction', async () => {
    const { ingest, declarations, sent } = harness(registry({ leaderAnnouncements: true }));
    expect(await ingest(message())).toBe('recorded');
    expect(await ingest(message({ id: 'M2', timestamp: 1_001, senderName: 'Gab 🔥' }))).toBe(
      'unchanged',
    );
    // The row's bookkeeping follows the latest message (replays must converge on it)…
    expect((await declarations.day(GROUP, DAY))[0]).toMatchObject({ score: 7, messageId: 'M2', name: 'Gab 🔥' });
    // …but the result was acknowledged once, on the message that first declared it.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'reaction', id: `ack:${GROUP}:M1` });
  });

  it('a later message replaces the declaration; an older replay does not', async () => {
    const { ingest, declarations } = harness();
    await ingest(message());
    await ingest(message({ id: 'M2', timestamp: 1_001, text: `${ORIGIN}/s/${token(4)}` }));
    await ingest(message({ id: 'M0', timestamp: 999, text: `${ORIGIN}/s/${token(2)}` }));
    expect((await declarations.day(GROUP, DAY))[0].score).toBe(4);
  });

  it('retries a failing write and reacts only once it succeeded', async () => {
    const declarations = memoryDeclarationStore();
    const record = vi
      .fn()
      .mockRejectedValueOnce(new Error('throttled'))
      .mockImplementation(declarations.record);
    const sent: OutboundCommand[] = [];
    const ingest = createIngest({
      groups: registry(),
      declarations: { ...declarations, record },
      outbound: { enqueue: async (c) => void sent.push(c) },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await ingest(message())).toBe('recorded');
    expect(record).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);

    const dead = createIngest({
      groups: registry(),
      declarations: { ...declarations, record: vi.fn().mockRejectedValue(new Error('down')) },
      outbound: { enqueue: async (c) => void sent.push(c) },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await dead(message({ id: 'M9' }))).toBe('failed');
    expect(sent).toHaveLength(1);
  });

  it('retries a refused acknowledgement, and a lost one never un-records the share', async () => {
    const declarations = memoryDeclarationStore();
    const sent: OutboundCommand[] = [];
    const enqueue = vi
      .fn<(c: OutboundCommand) => Promise<void>>()
      .mockRejectedValueOnce(new Error('sqs 503'))
      .mockImplementation(async (c) => void sent.push(c));
    const ingest = createIngest({
      groups: registry(),
      declarations,
      outbound: { enqueue },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await ingest(message())).toBe('recorded');
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);

    // The queue refuses for good: the row is durable and the outcome says so — the emoji
    // is what was lost, not the share.
    const dead = createIngest({
      groups: registry(),
      declarations,
      outbound: { enqueue: vi.fn().mockRejectedValue(new Error('sqs down')) },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await dead(message({ id: 'M2', timestamp: 1_001, text: `${ORIGIN}/s/${token(4)}` }))).toBe(
      'recorded',
    );
    expect((await declarations.day(GROUP, DAY))[0].score).toBe(4);
  });

  it('a failed write for one day still records the other day in the same message', async () => {
    const declarations = memoryDeclarationStore();
    const record = vi.fn((d: Parameters<typeof declarations.record>[0]) =>
      d.dayNumber === DAY ? Promise.reject(new Error('down')) : declarations.record(d),
    );
    const sent: OutboundCommand[] = [];
    const ingest = createIngest({
      groups: registry(),
      declarations: { ...declarations, record },
      outbound: { enqueue: async (c) => void sent.push(c) },
      leaders: memoryLeaderStore(),
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    const text = `${ORIGIN}/s/${token(7)} et hier ${ORIGIN}/s/${token(5, 'fr', false, DAY - 1)}`;
    expect(await ingest(message({ text }))).toBe('failed');
    expect((await declarations.day(GROUP, DAY - 1))[0].score).toBe(5);
    expect(await declarations.day(GROUP, DAY)).toEqual([]);
  });

  it('still reacts when the leader row cannot be claimed', async () => {
    const declarations = memoryDeclarationStore();
    const sent: OutboundCommand[] = [];
    const ingest = createIngest({
      groups: registry({ leaderAnnouncements: true }),
      declarations,
      outbound: { enqueue: async (c) => void sent.push(c) },
      leaders: { claim: async () => { throw new Error('throttled'); } },
      siteOrigin: ORIGIN,
      log: createLog('silent'),
      wait: async () => {},
      now: clock(),
    });
    expect(await ingest(message())).toBe('recorded');
    expect((await declarations.day(GROUP, DAY))[0].score).toBe(7);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'reaction' });
  });

  it('announces a lead CHANGE, with the operator name, and never the first share', async () => {
    const { ingest, sent } = harness(registry({ leaderAnnouncements: true, acknowledge: 'none' }));
    await ingest(message({ id: 'M1', text: `${ORIGIN}/s/${token(7)}` }));
    expect(sent).toEqual([]);
    await ingest(
      message({
        id: 'M2',
        timestamp: 1_001,
        sender: '33600000000@s.whatsapp.net',
        senderName: 'Zouzou',
        text: `${ORIGIN}/s/${token(3)}`,
      }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'message', text: 'Zou prend la tête avec 3.' });
    await ingest(message({ id: 'M3', timestamp: 1_002, text: `${ORIGIN}/s/${token(5)}` }));
    expect(sent).toHaveLength(1);
  });

  // WHO SHARED IT (2026-10-30): looked up beside the acknowledgement, never in front of it.
  it('hands the comment the sharer\'s round, and never holds an emoji back for the lookup', async () => {
    const member = { publicId: 'gabgabgabgab2345', name: 'Gab', started: true, tries: 7, progress: 100, solved: true, gaveUp: false, over: false, farGuesses: [] };
    const sharer = vi.fn(async () => member);
    const comment = vi.fn(async (_g: unknown, key: { sharer?: Promise<unknown> }) => ((await key.sharer) ? 'avec ses mots.' : 'sans.'));
    const said = harness(registry({ acknowledge: 'say' }), { comment, sharer });
    await said.ingest(message({ text: `gg ${ORIGIN}/s/${token(7)}/gabgabgabgab2345` }));
    expect(sharer).toHaveBeenCalledWith(expect.objectContaining({ id: GROUP }), expect.objectContaining({ publicId: 'gabgabgabgab2345', score: 7 }), expect.objectContaining({ id: 'M1' }));
    expect(said.sent[0]).toMatchObject({ kind: 'message', text: 'avec ses mots.' });
    // A react group: the emoji is queued while a lookup that never answers still hangs, and
    // ingest itself gives up on it at the budget.
    vi.useFakeTimers();
    try {
      const hung = harness(registry(), { sharer: () => new Promise(() => {}) });
      const done = hung.ingest(message());
      await vi.advanceTimersByTimeAsync(0);
      expect(hung.sent[0]).toMatchObject({ kind: 'reaction' });
      await vi.advanceTimersByTimeAsync(SHARER_BUDGET_MS);
      expect(await done).toBe('recorded');
    } finally {
      vi.useRealTimers();
    }
  });
});
