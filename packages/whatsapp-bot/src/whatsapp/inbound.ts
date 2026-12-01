// Baileys → our own message shape (#236). Every Baileys type stops here: what leaves is
// `InboundMessage` (domain/message.ts). Group messages only — the bot has nothing to do
// with a direct message — and every JID that names a PERSON (the sender, a mention) is
// canonicalised to its phone-number form where one is known, so one person is one player
// key whichever addressing mode a given message travelled under. The message KEY's own
// participant is kept as it came: it is what a reaction or a quote has to name.

import {
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  type WAMessage,
} from 'baileys';
import type { Delivery, InboundMessage, Mention } from '../domain/message';

// A JID → the player key it stands for: identity on a phone-number JID, and a LID mapped to
// its phone number when the transport knows one (client.ts reads the mapping Baileys keeps
// in the auth store — a local lookup, never a network call). A LID nobody can map is its
// own key.
export type PlayerKeyResolver = (jid: string) => Promise<string>;

// Prefer the phone-number JID: `participant` when it already is one, else the `…Alt`
// field WhatsApp attaches to a LID-addressed message. Falls back to the LID itself.
export function canonicalSender(key: WAMessage['key']): string | null {
  const candidates = [key.participant, key.participantAlt].filter(
    (j): j is string => typeof j === 'string' && j !== '',
  );
  const pn = candidates.find((j) => j.endsWith('@s.whatsapp.net'));
  const chosen = pn ?? candidates[0];
  return chosen ? jidNormalizedUser(chosen) : null;
}

function messageText(message: WAMessage): string {
  const content = normalizeMessageContent(message.message);
  if (!content) return '';
  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ''
  );
}

function contextInfo(message: WAMessage) {
  const content = normalizeMessageContent(message.message);
  if (!content) return undefined;
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    undefined
  );
}

export function messageSeconds(ts: WAMessage['messageTimestamp']): number {
  if (ts == null) return 0;
  if (typeof ts === 'number') return ts;
  return Number(ts.toString());
}

// HOW A MESSAGE ARRIVED. Baileys marks a `messages.upsert` `notify` for a message that has
// just arrived and `append` for one delivered from WhatsApp's OFFLINE queue on reconnect
// (and for the socket's own sends). The task restarts on every deploy, and a mention sent
// during that minute comes back as `append`; so an offline delivery is LIVE while the
// message is RECENT (`OFFLINE_LIVE_S`): an answer to a question asked a minute ago is an
// answer. Older, it is LATE — the bot was away: it is remembered, so the day is whole, and
// answered only when it was addressed to the bot; an emoji on last night's share is a bot
// waking up confused, and so is chiming in on talk from hours ago. History sync
// (`messaging-history.set`) is a different event, a REPLAY, and is never live.
export const OFFLINE_LIVE_S = 10 * 60;

export function deliveryOf(type: 'notify' | 'append', timestampS: number, nowS: number): 'live' | 'late' {
  return type === 'notify' || nowS - timestampS <= OFFLINE_LIVE_S ? 'live' : 'late';
}

export async function toInbound(
  message: WAMessage,
  delivery: Delivery,
  resolve: PlayerKeyResolver,
): Promise<InboundMessage | null> {
  const key = message.key;
  const group = key.remoteJid ?? '';
  if (!isJidGroup(group) || !key.id) return null;
  const canonical = key.fromMe ? null : canonicalSender(key);
  if (!key.fromMe && !canonical) return null;
  // The `…Alt` field is the first answer; a LID-addressed message that came without one
  // (a history replay, typically) still resolves through the mapping the socket holds.
  const sender = canonical ? await resolve(canonical) : 'me';
  // Normalised (the device suffix dropped) exactly as Baileys itself normalises the
  // participant it writes into a quote's contextInfo — but NEVER canonicalised: in a
  // LID-addressed group this is the LID, and the LID is what the message key says.
  const participant = key.participant ? jidNormalizedUser(key.participant) : sender;
  const info = contextInfo(message);
  let quoted: InboundMessage['quoted'];
  if (info?.stanzaId && info.participant) {
    const participant = jidNormalizedUser(info.participant);
    // The quoted content rides along with the reply (`quotedMessage`): no lookup, and a
    // quote of a message this process never saw (before a restart) still has its words.
    const text = info.quotedMessage ? messageText({ message: info.quotedMessage } as WAMessage) : '';
    quoted = { id: info.stanzaId, participant, player: await resolve(participant), text };
  }
  const mentions: Mention[] = [];
  for (const raw of info?.mentionedJid ?? []) {
    const jid = jidNormalizedUser(raw);
    mentions.push({ jid, player: await resolve(jid) });
  }
  return {
    group,
    id: key.id,
    sender,
    participant,
    ...(key.participantAlt ? { participantAlt: jidNormalizedUser(key.participantAlt) } : {}),
    senderName: message.pushName ?? '',
    text: messageText(message),
    timestamp: messageSeconds(message.messageTimestamp),
    fromMe: key.fromMe === true,
    mentions,
    ...(quoted ? { quoted } : {}),
    ...(info?.isForwarded ? { forwarded: true as const } : {}),
    delivery,
  };
}
