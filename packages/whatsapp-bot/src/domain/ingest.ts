// The per-message pipeline (#236): allow-list → share links → durable declaration →
// acknowledgement → (optionally) the new-leader line. A message that carries no valid share
// does nothing at all.
//
// A SHARE OF THE OTHER LANGUAGE IS RECORDED TOO (user-decided 2026-09-29). A group plays
// one language — its podium, its leader, its reminder — and a player who also shares the
// other language's puzzle is acknowledged like anyone (the line reads it against that
// puzzle's own players), listed in one closing line of the podium, and answered about by
// the chat tools. It claims no lead: the leader is the group's puzzle's.
//
// The model reaches this path through ONE injected function (`deps.comment`) and only for a
// group configured `acknowledge: "say"`. Everything that DECIDES anything here is still
// model-free — the share decodes deterministically, the row is written before a word is
// composed, and the band is the bot's — so a model that is slow, wrong or absent costs the
// words and nothing else.
//
// A Dynamo failure is RETRIED, not reacted past: "Do not react as though the score was
// recorded." Baileys delivers a live message once, so a write that fails for good is a
// lost share the log says so about — the accepted integration failure, made visible.

import type { BotMemberRound } from '@whippin/shared';
import type { GroupConfig, GroupRegistry } from '../config/groupConfig';
import type { Log } from '../log';
import { tag } from '../log';
import { commandIds, type OutboundCommand, type OutboundQueue } from '../outbound/commands';
import type { DeclarationStore, Declaration } from './declarations';
import type { LeaderStore } from './leader';
import type { SharerLookup } from './playerIds';
import { within } from '../puzzle/groupRounds';
import type { InboundMessage } from './message';
import { displayName } from './names';
import { rankOf } from './podium';
import { renderLeader } from './podiumText';
import { reactionFor } from './reactions';
import { sharesIn, type DecodedShare } from './share';

export interface IngestDeps {
  groups: GroupRegistry;
  declarations: DeclarationStore;
  outbound: OutboundQueue;
  leaders: LeaderStore;
  siteOrigin: string;
  log: Log;
  now?: () => Date;
  wait?: (ms: number) => Promise<void>;
  // Writes the line for `acknowledge: "say"`. A function rather than a provider, so the
  // domain stays model-free and testable: whoever supplies it owns the prompt, the ceiling
  // and the retries (`llm/shareComment.ts`, wired in main.ts). Absent, or answering null,
  // means the emoji stands in. `said` is what the player wrote around the share, as the
  // caller remembered it (below).
  // `sharer` is the sharer's own round when `sharer` below found it — a promise, since the
  // line awaits it beside its other facts rather than after them.
  comment?: (
    group: GroupConfig,
    key: { dayNumber: number; sender: string; lang: string; said?: string; sharer?: Promise<BotMemberRound | null> },
  ) => Promise<string | null>;
  // WHO SHARED IT, AS THE WHIPPIN GROUP KNOWS THEM (2026-10-30, `playerIds.ts`): verifies a
  // signed share against the group's rounds and remembers the sender's account, or finds a
  // sender already known. Run BESIDE the acknowledgement, bounded by `SHARER_BUDGET_MS`:
  // it never holds an emoji back, and a lookup that fails costs the mapping and the words
  // about their guesses, nothing else.
  sharer?: SharerLookup;
  // Told a line ONCE IT IS QUEUED — the line is a turn in the group's conversation and the
  // caller remembers it as one (main.ts) — and never for a line the queue refused for
  // good: remembered, that would be a message the bot believes it sent and nobody read.
  spoken?: (group: GroupConfig, line: string, message: InboundMessage) => void;
}

// `failed` WINS over `recorded`: a message carrying two days, one of which could not be
// written, reports the LOSS, because the loss is the half a caller must not miss — the
// share that did land is already durable and needs nobody's attention.
export type IngestOutcome = 'ignored' | 'no_share' | 'recorded' | 'unchanged' | 'failed';

const WRITE_ATTEMPTS = 3;
// How long a share may wait on finding its sharer. The rounds read behind it is cached for a
// minute; this bounds a cold one.
export const SHARER_BUDGET_MS = 3000;


export function createIngest(deps: IngestDeps) {
  const now = deps.now ?? (() => new Date());
  const wait = deps.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));

  // Every write on this path gets the same short backoff: the durable row, and the
  // commands that acknowledge it. A transient refusal from either store is not a reason to
  // lose a share, or to lose the emoji a recorded share was owed.
  async function withRetry<T>(write: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        if (attempt + 1 >= WRITE_ATTEMPTS) throw error;
        await wait(200 * 2 ** attempt * (0.5 + Math.random()));
      }
    }
  }

  // The acknowledgement is queued AFTER the row is durable, and its failure is its own:
  // the share is recorded and on the podium whatever happens here, so a queue that
  // refuses for good costs the emoji or the line, logged, and never the outcome — an
  // `ingest` that threw past a recorded share would report a loss that did not happen.
  async function enqueue(command: OutboundCommand, group: string): Promise<boolean> {
    try {
      await withRetry(() => deps.outbound.enqueue(command));
      return true;
    } catch (error) {
      deps.log.error(
        { event: 'outbound.enqueue_failed', group: tag(group), kind: command.kind, error: (error as Error).message },
        'could not queue an acknowledgement; the share itself is recorded',
      );
      return false;
    }
  }

  // `said`: WHAT THE PLAYER WROTE AROUND THE SHARE, as the caller already remembered it for
  // the conversation — the generated share block out, every mention named (main.ts
  // `remember`) — and only where the group's chat is on, since that is where such text
  // already reaches the model. The share line answers it too (2026-09-14): "fais un
  // commentaire gentil, c'était déjà assez chiant de faire 64 essais" came in the same
  // message as the share, and the line — which was never shown it — answered with the
  // player's worst score of the fortnight. The acknowledgement is that message's answer,
  // so it is the one that has to have read it.
  return async function ingest(message: InboundMessage, said?: string): Promise<IngestOutcome> {
    const group = deps.groups.get(message.group);
    if (!group || message.fromMe) return 'ignored';
    // One declaration per (language, day) per message: a message pasting two tokens of one
    // day means the last one (the same message id cannot supersede itself).
    const byDay = new Map<string, DecodedShare>();
    for (const share of sharesIn(message.text, deps.siteOrigin)) byDay.set(`${share.lang}:${share.dayNumber}`, share);
    if (byDay.size === 0) return 'no_share';

    let outcome: IngestOutcome = 'unchanged';
    let failed = false;
    const recorded: DecodedShare[] = [];
    const announcements: OutboundCommand[] = [];
    for (const share of byDay.values()) {
      const declaration: Declaration = {
        group: group.id,
        dayNumber: share.dayNumber,
        sender: message.sender,
        score: share.score,
        capped: share.capped,
        token: share.token,
        messageId: message.id,
        messageTs: message.timestamp,
        name: message.senderName,
        receivedAt: now().toISOString(),
        lang: share.lang,
      };
      let result;
      try {
        result = await withRetry(() => deps.declarations.record(declaration));
      } catch (error) {
        deps.log.error(
          {
            event: 'share.write_failed',
            group: tag(group.id),
            sender: tag(message.sender),
            messageId: message.id,
            error: (error as Error).message,
          },
          'could not record a share; the podium may be incomplete',
        );
        // One day's write failing is no reason to abandon the other day this same message
        // carries: WhatsApp delivers it once, so what is skipped here is simply lost.
        failed = true;
        continue;
      }
      deps.log.info(
        {
          event: 'share.' + result,
          group: tag(group.id),
          sender: tag(message.sender),
          messageId: message.id,
          day: share.dayNumber,
          lang: share.lang,
          score: share.capped ? 'capped' : share.score,
          delivery: message.delivery,
        },
        'share',
      );
      if (result !== 'recorded') continue;
      outcome = 'recorded';
      recorded.push(share);

      if (group.leaderAnnouncements && share.lang === group.language && !share.capped) {
        // THE CLAIM RUNS ON A REPLAY TOO. The row holds the day's best, so a replayed
        // share that left it stale would have the next live one announce a lead it does
        // not hold. Only the ANNOUNCEMENT is live-only: history is not news.
        try {
          const lead = await deps.leaders.claim({
            group: group.id,
            lang: share.lang,
            dayNumber: share.dayNumber,
            sender: message.sender,
            score: share.score,
          });
          if (lead === 'took_lead' && message.delivery === 'live') {
            const name = displayName(group, message.sender, message.senderName);
            announcements.push({
              id: commandIds.leader(group.id, share.dayNumber, message.sender, share.score),
              kind: 'message',
              group: group.id,
              text: renderLeader(name, share.score, group.language),
            });
          }
        } catch (error) {
          // The announcement is decoration; the acknowledgement is not. A claim that
          // throws must not take the reaction down with it — the share IS recorded.
          deps.log.warn(
            { event: 'leader.claim_failed', group: tag(group.id), error: (error as Error).message },
            'could not update the day leader',
          );
        }
      }
    }

    // ONE acknowledgement per MESSAGE, whatever it carried. WhatsApp holds a single
    // reaction per account per message and the command id is keyed by the message, so
    // queueing one per DAY would leave an arbitrary survivor to decide it. The group's own
    // language comes first; then the best result the message showed is the one it is
    // acknowledged for, a ∞ run being the worst of them.
    const own = (share: DecodedShare) => share.lang === group.language;
    const worse = (a: DecodedShare, b: DecodedShare) => (own(a) !== own(b) ? own(b) : rankOf(a) > rankOf(b));
    const best = recorded.reduce<DecodedShare | null>((kept, share) => (kept && !worse(kept, share) ? kept : share), null);
    // Started before the acknowledgement and awaited only after it is queued.
    const sharer =
      best && deps.sharer
        ? within(deps.sharer(group, best, message), SHARER_BUDGET_MS).catch((error: Error) => {
            deps.log.warn({ event: 'players.lookup_failed', group: tag(group.id), error: error.message }, 'the sharer stays unknown');
            return null;
          })
        : null;
    if (group.acknowledge !== 'none' && message.delivery === 'live' && best) {
      // A LINE WHEN ASKED FOR ONE, THE EMOJI WHEN THERE IS NONE. The share is already
      // durable; what is being chosen here is only how it is acknowledged, and an
      // unavailable model may cost the words but never the acknowledgement itself.
      const line =
        group.acknowledge === 'say' && deps.comment
          ? await deps
              .comment(group, { dayNumber: best.dayNumber, sender: message.sender, lang: best.lang, ...(said ? { said } : {}), ...(sharer ? { sharer } : {}) })
              .catch((error) => {
                deps.log.warn(
                  { event: 'share.comment_threw', group: tag(group.id), error: (error as Error).message },
                  'the line failed; acknowledging with the emoji',
                );
                return null;
              })
          : null;
      const queued = await enqueue(
        line
          ? {
              id: commandIds.ack(group.id, message.id),
              kind: 'message',
              group: group.id,
              text: line,
              replyTo: { id: message.id, participant: message.participant, text: message.text },
            }
          : {
              id: commandIds.ack(group.id, message.id),
              kind: 'reaction',
              group: group.id,
              target: { id: message.id, participant: message.participant },
              emoji: reactionFor(best.score, best.capped),
            },
        group.id,
      );
      if (line && queued) deps.spoken?.(group, line, message);
    }
    // Queued after the acknowledgement. The queue is standard SQS and promises no order, so
    // this buys a tendency and not a guarantee — worth having, since the two are usually
    // seconds apart and the acknowledgement reading second is merely odd, never wrong.
    for (const announcement of announcements) await enqueue(announcement, group.id);
    // Settled before the message's turn moves on, so a conversation about the share a
    // moment later already knows who shared it.
    await sharer;
    return failed ? 'failed' : outcome;
  };
}
