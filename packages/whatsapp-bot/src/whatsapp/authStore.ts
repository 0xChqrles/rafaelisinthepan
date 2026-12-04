// Durable Baileys auth state in the bot's DynamoDB table (#236): the credentials and every
// Signal key, under the `AUTH#bot` keyspace — device state with no group dimension.
// Container-local files are never an authority: the task loads this before opening the
// socket, persists every `creds.update` and key mutation through it, and a replacement
// task reconnects without pairing again.
//
// Values are stored as JSON through Baileys' own `BufferJSON` (its Buffer encoding), so a
// round trip yields exactly the objects the socket handed over. The same store serves the
// operator's pairing CLI, which is how a pairing made on a laptop is what Fargate resumes.
//
// INVALIDATION IS A FLAG, NOT AN ERASE: when WhatsApp logs the device out, the task marks
// the state invalidated and stops. Nothing is deleted and nothing is re-minted — re-pairing
// is an explicit operator act (`pnpm bot:pair`), which clears the flag.

import { gunzipSync, gzipSync } from 'node:zlib';
import {
  BatchGetItemCommand,
  BatchWriteItemCommand,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
} from 'baileys';

export const AUTH_PARTITION = 'AUTH#bot';
const CREDS_SK = 'creds';
const STATUS_SK = 'status';
// The single-session lease (`lease.ts`) lives in this partition too. Its name is declared
// HERE, with the partition's other sort keys, so `wipe()` below can exclude it by name —
// and so the two files cannot drift into a cycle over one string.
export const LEASE_SORT_KEY = 'lease';
const keySk = (type: string, id: string) => `key#${type}#${id}`;

export interface DurableAuth {
  state: AuthenticationState;
  // Snapshots the credentials NOW and queues the write. Snapshot-at-call plus a strict
  // queue is what keeps the stored state monotonic — see the implementation.
  saveCreds(): Promise<void>;
  // Resolves once every queued snapshot has SETTLED, and REJECTS if the last one did not
  // land. The socket fires `creds.update` and moves on, so without a drain a shutdown (or
  // the pairing CLI exiting) can leave the last snapshot — the one that registered the
  // device — unwritten. And a drain that only WAITED could not say so: the failed write
  // was reported to its own `saveCreds()` caller, which had already moved on, and pairing
  // then printed success over a store holding a session nobody can resume. A rejection
  // here means exactly one thing — the stored state is BEHIND what the socket holds.
  drain(): Promise<void>;
  // The session state (creds + Signal keys + the invalidation flag) — the explicit
  // operator reset before a re-pair. It KEEPS the lease: the caller is holding it while
  // wiping, and deleting it would leave the pairing to run unleashed (renewing against a
  // row that no longer exists fails forever, so nothing would notice) with a second
  // process free to open a competing socket mid-pair.
  wipe(): Promise<void>;
}

export interface AuthStatus {
  invalidated: boolean;
  at?: string;
  reason?: string;
}

// A LARGE VALUE IS STORED GZIPPED, as binary `gz` in place of the JSON `data`. DynamoDB
// refuses an item over 400 KB, and one Signal value outgrows it on its own: Baileys'
// group cipher stores a skipped message key on every send it ENCRYPTS
// (`group_cipher.js` asks for `iteration + 1`), so the bot's own sender key in a busy
// group gains one key per message up to the library's cap (`MAX_MESSAGE_KEYS` 2000) —
// ~450 KB of JSON. The write that failed was the one in front of every send to that
// group, so the bot stayed connected and went silent there. Gzipped, a full record is
// ~120 KB (it was 409 KB → 110 KB at 1836 keys). Small values stay plain JSON, readable
// in the console; the two shapes are the encoding, chosen per write.
export const COMPRESS_FROM_BYTES = 32 * 1024;

function encode(value: unknown): Record<string, AttributeValue> {
  const json = JSON.stringify(value, BufferJSON.replacer);
  return Buffer.byteLength(json) < COMPRESS_FROM_BYTES
    ? { data: { S: json } }
    : { gz: { B: gzipSync(json) } };
}

function decode<T>(item: Record<string, AttributeValue> | undefined): T | null {
  const json = item?.gz?.B ? gunzipSync(item.gz.B).toString('utf8') : item?.data?.S;
  if (!json) return null;
  return JSON.parse(json, BufferJSON.reviver) as T;
}

// IS THERE A SESSION TO RESUME? `creds.me` PLUS proof a flow COMPLETED — `registered`
// for pairing-code, `account` for QR — and NOT `me` alone.
//
// Baileys sets `registered` in exactly ONE place: the `link_code_pairing_ref` branch of
// `messages-recv`, which is the PAIRING-CODE flow's completion. A device linked by QR
// never gets it, and nothing in the library ever READS the flag. What Baileys itself
// branches on is `creds.me` (`Socket/socket.js`: `if (!creds.me)` register, else
// `generateLoginNode(creds.me.id)`), so gating on `registered` alone reported
// `auth.unpaired` forever over a working QR session.
//
// But `me` alone over-claims the other way: `requestPairingCode` sets `creds.me`
// OPTIMISTICALLY before the user approves anything (`Socket/socket.js`), and `registered`
// is what marks that flow's completion. Between "code requested" and "code entered" the
// stored state is `me` set / `registered: false` / no `account` — a session the server
// never registered. Gating on `me` alone would refuse a retry without `--reset` over a
// session that was never linked, and send the task to log in with an identity nobody
// honours. Both completed flows are distinguishable from requested-only: QR/pair-success
// sets `account` (`configureSuccessfulPairing`), pairing-code completion sets
// `registered`.
//
// A `me` that WhatsApp no longer honours is not this predicate's problem: the socket is
// refused, the close comes back `loggedOut`, and the status row goes INVALIDATED — the
// fail-closed path, which is the honest place for that answer.
export const hasPairedDevice = (
  creds:
    | { me?: { id?: string } | null; registered?: boolean; account?: unknown }
    | null
    | undefined,
): boolean =>
  typeof creds?.me?.id === 'string' &&
  creds.me.id !== '' &&
  (creds.registered === true || creds.account != null);

export async function readAuthStatus(client: DynamoDBClient, table: string): Promise<AuthStatus> {
  const item = (
    await client.send(
      new GetItemCommand({
        TableName: table,
        Key: { pk: { S: AUTH_PARTITION }, sk: { S: STATUS_SK } },
        ConsistentRead: true,
      }),
    )
  ).Item;
  if (!item) return { invalidated: false };
  return {
    invalidated: item.invalidated?.BOOL === true,
    at: item.at?.S,
    reason: item.reason?.S,
  };
}

export async function markAuthInvalidated(
  client: DynamoDBClient,
  table: string,
  reason: string,
  now = new Date(),
): Promise<void> {
  await client.send(
    new PutItemCommand({
      TableName: table,
      Item: {
        pk: { S: AUTH_PARTITION },
        sk: { S: STATUS_SK },
        invalidated: { BOOL: true },
        at: { S: now.toISOString() },
        reason: { S: reason },
      },
    }),
  );
}

export async function clearAuthInvalidated(client: DynamoDBClient, table: string): Promise<void> {
  await client.send(
    new DeleteItemCommand({
      TableName: table,
      Key: { pk: { S: AUTH_PARTITION }, sk: { S: STATUS_SK } },
    }),
  );
}

export async function useDynamoAuthState(client: DynamoDBClient, table: string): Promise<DurableAuth> {
  const stored = (
    await client.send(
      new GetItemCommand({
        TableName: table,
        Key: { pk: { S: AUTH_PARTITION }, sk: { S: CREDS_SK } },
        ConsistentRead: true,
      }),
    )
  ).Item;
  const creds: AuthenticationCreds = decode<AuthenticationCreds>(stored) ?? initAuthCreds();

  const state: AuthenticationState = {
    creds,
    keys: {
      async get(type, ids) {
        const out: { [id: string]: SignalDataTypeMap[typeof type] } = {};
        const unique = [...new Set(ids)];
        for (let i = 0; i < unique.length; i += 100) {
          let keys: Record<string, AttributeValue>[] = unique
            .slice(i, i + 100)
            .map((id) => ({ pk: { S: AUTH_PARTITION }, sk: { S: keySk(type, id) } }));
          while (keys.length > 0) {
            const response = await client.send(
              new BatchGetItemCommand({
                RequestItems: { [table]: { Keys: keys, ConsistentRead: true } },
              }),
            );
            for (const item of response.Responses?.[table] ?? []) {
              const id = item.sk?.S?.slice(keySk(type, '').length) ?? '';
              let value = decode<unknown>(item);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
              }
              if (value !== null) out[id] = value as SignalDataTypeMap[typeof type];
            }
            keys = response.UnprocessedKeys?.[table]?.Keys ?? [];
          }
        }
        return out;
      },
      async set(data) {
        const writes: { PutRequest?: { Item: Record<string, AttributeValue> }; DeleteRequest?: { Key: Record<string, AttributeValue> } }[] = [];
        for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
          for (const [id, value] of Object.entries(data[type] ?? {})) {
            const key = { pk: { S: AUTH_PARTITION }, sk: { S: keySk(type, id) } };
            writes.push(
              value
                ? { PutRequest: { Item: { ...key, ...encode(value) } } }
                : { DeleteRequest: { Key: key } },
            );
          }
        }
        for (let i = 0; i < writes.length; i += 25) {
          let batch = writes.slice(i, i + 25);
          while (batch.length > 0) {
            const response = await client.send(
              new BatchWriteItemCommand({ RequestItems: { [table]: batch } }),
            );
            batch = (response.UnprocessedItems?.[table] ?? []) as typeof batch;
          }
        }
      },
    },
  };

  // CREDENTIAL WRITES ARE SERIALIZED, and it is a correctness rule rather than tidiness.
  // `creds` is ONE mutable object Baileys edits in place, and every `creds.update` writes
  // the WHOLE of it. Fired concurrently, two writes race, and the loser is whichever the
  // network delivers last — so an OLDER snapshot can land on top of a newer one and the
  // stored state goes BACKWARDS. What that costs is exactly what durable auth exists to
  // buy: a task that restarts onto a half-registered session and has to be paired again.
  // Each call snapshots at CALL time and joins the queue, so the writes land in the order
  // they were asked for and the last one to land is the newest.
  let queue: Promise<void> = Promise.resolve();
  // Why the LATEST snapshot is not in the store, or null while it is. The writes land in
  // order, so the newest to settle decides: its success means the store holds what the
  // socket holds, its failure means the store is behind — whatever older writes did.
  let behind: Error | null = null;

  return {
    state,
    saveCreds() {
      const snapshot = encode(creds);
      const attempt = queue.then(async () => {
        try {
          await client.send(
            new PutItemCommand({
              TableName: table,
              Item: { pk: { S: AUTH_PARTITION }, sk: { S: CREDS_SK }, ...snapshot },
            }),
          );
          behind = null;
        } catch (error) {
          behind = error as Error;
          throw error;
        }
      });
      // A failed write must not poison the queue for every save after it: the caller is
      // handed this attempt's rejection, and the chain carries on from a settled promise.
      queue = attempt.catch(() => {});
      return attempt;
    },
    async drain() {
      await queue;
      if (behind) {
        throw new Error(`The last credential snapshot was not stored: ${behind.message}`);
      }
    },
    async wipe() {
      // The keyspace is small (creds + a few hundred keys); paged Query + batched deletes.
      let cursor: Record<string, AttributeValue> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: table,
            KeyConditionExpression: '#pk = :pk',
            ExpressionAttributeNames: { '#pk': 'pk' },
            ExpressionAttributeValues: { ':pk': { S: AUTH_PARTITION } },
            ProjectionExpression: 'pk, sk',
            ...(cursor ? { ExclusiveStartKey: cursor } : {}),
          }),
        );
        const keys = (page.Items ?? [])
          .filter((item) => item.sk?.S !== LEASE_SORT_KEY)
          .map((item) => ({ pk: item.pk!, sk: item.sk! }));
        for (let i = 0; i < keys.length; i += 25) {
          let batch = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
          while (batch.length > 0) {
            const response = await client.send(
              new BatchWriteItemCommand({ RequestItems: { [table]: batch } }),
            );
            batch = (response.UnprocessedItems?.[table] ?? []) as typeof batch;
          }
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
    },
  };
}
