import { tokenStore } from "@/auth/session";
import { legacyQueueWrapper, requireQueueSession, sessionQueueKey, type QueueKey, type QueueKind } from "./outboxCrypto";

export type OutboxEntry = {
  owner: string;
  id: string;
  createdAt: number;
  revision: number;
  attempts: number;
  retryAt: number;
  error?: { message: string; blocked: boolean };
};

type Codec<Entry> = {
  encode: (entry: Entry) => Promise<ArrayBuffer>;
  decode: (bytes: ArrayBuffer) => Entry;
};
type SealedEntry = {
  partition: string;
  id: string;
  revision: number;
  iv: Uint8Array;
  data: ArrayBuffer;
  legacy?: { publicKey: string; tag: string };
};
const LEGACY = "pending";
const SEALED = "sealed";
const UNASSIGNED = "legacy";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function encodeOutboxPayload(value: unknown, file?: Blob) {
  const json = encoder.encode(JSON.stringify(value));
  const payload = new Uint8Array(4 + json.length + (file?.size ?? 0));
  new DataView(payload.buffer).setUint32(0, json.length);
  payload.set(json, 4);
  if (file) payload.set(new Uint8Array(await file.arrayBuffer()), 4 + json.length);
  return payload.buffer;
}

export function decodeOutboxPayload<T>(bytes: ArrayBuffer) {
  const end = 4 + new DataView(bytes).getUint32(0);
  if (end > bytes.byteLength) throw new Error("Unreadable offline draft");
  return { value: JSON.parse(decoder.decode(new Uint8Array(bytes, 4, end - 4))) as T, file: bytes.slice(end) };
}

function finish(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Offline storage transaction aborted"));
  });
}

export function createOutboxStore<Entry extends OutboxEntry>(
  name: string, queue: QueueKind, keyField: keyof Entry & string,
  codec: Codec<Entry> = { encode: encodeOutboxPayload, decode: bytes => decodeOutboxPayload<Entry>(bytes).value },
) {
  let connection: Promise<IDBDatabase> | undefined;
  let migration: Promise<void> | undefined;

  function database() {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LEGACY)) {
          db.createObjectStore(LEGACY, { keyPath: ["owner", keyField] }).createIndex("owner", "owner");
        }
        db.createObjectStore(SEALED, { keyPath: "id" }).createIndex("partition", "partition");
      };
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(new Error("Another tab still has the old offline queue open"));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); connection = undefined; migration = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => { connection = undefined; throw error; });
    return connection;
  }

  function additionalData(owner: string, entry: Pick<SealedEntry, "id" | "revision">) {
    return encoder.encode(JSON.stringify([1, queue, owner, entry.id, entry.revision]));
  }

  async function seal(entry: Entry, grant: QueueKey, publicKey?: string): Promise<SealedEntry> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const { id, revision } = entry;
    const data = await crypto.subtle.encrypt({
      name: "AES-GCM", iv, additionalData: additionalData(entry.owner, entry),
    }, grant.key, await codec.encode(entry));
    return publicKey
      ? { partition: UNASSIGNED, id, revision, iv, data, legacy: { publicKey, tag: grant.partition } }
      : { partition: grant.partition, id, revision, iv, data };
  }

  async function migrateLegacy() {
    const db = await database();
    const read = db.transaction(LEGACY);
    const request = read.objectStore(LEGACY).getAll();
    await finish(read);
    const rows = request.result as Entry[];
    if (!rows.length) return;
    const wrapper = await legacyQueueWrapper(queue);
    const ownerKeys = new Map<string, QueueKey>();
    for (const entry of rows) {
      const grant = ownerKeys.get(entry.owner) ?? await wrapper.forOwner(entry.owner);
      ownerKeys.set(entry.owner, grant);
      // Older drafts had no integrity check. Keep their payload and submission ID, and ask the
      // owner to review them before the first replay from the protected queue.
      const recovered = entry.error?.blocked ? entry : {
        ...entry,
        error: { blocked: true, message: "این مورد از نسخهٔ قبلی بازیابی شد. پیش از ارسال آن را بررسی کنید." },
      };
      const envelope = await seal(recovered, grant, wrapper.publicKey);
      const write = db.transaction([LEGACY, SEALED], "readwrite", { durability: "strict" });
      const old = write.objectStore(LEGACY);
      const key = [entry.owner, entry[keyField] as IDBValidKey];
      const current = old.get(key);
      current.onsuccess = () => {
        const saved = current.result as Entry | undefined;
        if (saved?.id !== entry.id || saved.revision !== entry.revision) return;
        write.objectStore(SEALED).add(envelope);
        old.delete(key);
      };
      await finish(write);
    }
  }

  function protectLegacy() {
    migration ??= migrateLegacy().catch(error => { migration = undefined; throw error; });
    return migration;
  }

  function readPartitions(store: IDBObjectStore, partition: string) {
    const index = store.index("partition");
    const own = index.getAll(partition);
    const legacy = index.getAll(UNASSIGNED);
    return { own, legacy };
  }

  async function snapshot(db: IDBDatabase, owner: string, grant: QueueKey, revision: number) {
    const tx = db.transaction(SEALED);
    const { own, legacy } = readPartitions(tx.objectStore(SEALED), grant.partition);
    await finish(tx);
    const entries: Entry[] = [];
    const versions = new Map<string, number>();
    const legacyTags = new Set<string>();
    for (const envelope of [...own.result, ...legacy.result] as SealedEntry[]) {
      requireQueueSession(revision);
      const wrapped = envelope.legacy;
      const access = wrapped ? await sessionQueueKey(queue, owner, revision, wrapped.publicKey) : grant;
      if (wrapped && access.partition !== wrapped.tag) continue;
      if (wrapped) legacyTags.add(wrapped.tag);
      const bytes = await crypto.subtle.decrypt({
        name: "AES-GCM", iv: envelope.iv, additionalData: additionalData(owner, envelope),
      }, access.key, envelope.data);
      const entry = codec.decode(bytes);
      if (entry.owner !== owner || entry.id !== envelope.id || entry.revision !== envelope.revision) {
        throw new Error("Unreadable offline draft");
      }
      entries.push(entry);
      versions.set(entry.id, entry.revision);
    }
    requireQueueSession(revision);
    return { entries: entries.sort((a, b) => a.createdAt - b.createdAt), versions, legacyTags };
  }

  async function list(owner: string, revision: number) {
    requireQueueSession(revision);
    await protectLegacy();
    const grant = await sessionQueueKey(queue, owner, revision);
    return (await snapshot(await database(), owner, grant, revision)).entries;
  }

  async function add(entry: Entry, revision: number, prepare?: (pending: Entry[]) => Entry) {
    requireQueueSession(revision);
    await protectLegacy();
    const grant = await sessionQueueKey(queue, entry.owner, revision);
    const db = await database();
    // WebCrypto runs outside IDB transactions. Compare the same snapshot inside the write to preserve
    // delivery uniqueness and picking quantity limits across tabs.
    for (let attempt = 0; attempt < 5; attempt++) {
      const { entries, versions, legacyTags } = await snapshot(db, entry.owner, grant, revision);
      if (entries.some(row => row[keyField] === entry[keyField])) throw new DOMException("Draft already exists", "ConstraintError");
      const saved = prepare ? prepare(entries) : entry;
      const envelope = await seal(saved, grant);
      requireQueueSession(revision);
      const tx = db.transaction(SEALED, "readwrite", { durability: "strict" });
      const store = tx.objectStore(SEALED);
      const { own, legacy } = readPartitions(store, grant.partition);
      let inserted = false;
      legacy.onsuccess = () => {
        const current = (own.result as SealedEntry[]).concat(
          (legacy.result as SealedEntry[]).filter(row => row.legacy && legacyTags.has(row.legacy.tag)),
        );
        if (current.length !== versions.size || current.some(row => versions.get(row.id) !== row.revision)) return;
        if (!tokenStore.active(revision)) return;
        store.add(envelope);
        inserted = true;
      };
      await finish(tx);
      if (inserted) return saved;
    }
    throw new Error("Offline queue changed while saving");
  }

  async function update(entry: Entry, revision: number, changes: Partial<Entry> | null) {
    requireQueueSession(revision);
    const grant = await sessionQueueKey(queue, entry.owner, revision);
    const next = changes && { ...entry, ...changes, revision: entry.revision + 1 };
    const envelope = next && await seal(next, grant);
    const db = await database();
    requireQueueSession(revision);
    const tx = db.transaction(SEALED, "readwrite", { durability: "strict" });
    const store = tx.objectStore(SEALED);
    const request = store.get(entry.id);
    let updated = false;
    request.onsuccess = () => {
      const stored = request.result as SealedEntry | undefined;
      if (stored?.revision !== entry.revision || !tokenStore.active(revision)) return;
      if (envelope) store.put(envelope);
      else store.delete(entry.id);
      updated = true;
    };
    await finish(tx);
    return { updated, next };
  }

  return { list, add, update, protectLegacy };
}
