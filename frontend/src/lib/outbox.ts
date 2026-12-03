export type OutboxEntry = {
  owner: string;
  id: string;
  createdAt: number;
  revision: number;
  attempts: number;
  retryAt: number;
  error?: { message: string; blocked: boolean };
};

const STORE = "pending";

function finish(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export function createOutboxStore<Entry extends OutboxEntry>(name: string, keyField: keyof Entry & string) {
  let connection: Promise<IDBDatabase> | undefined;

  function database() {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: ["owner", keyField] }).createIndex("owner", "owner");
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => { connection = undefined; throw error; });
    return connection;
  }

  async function list(owner: string): Promise<Entry[]> {
    const db = await database();
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).index("owner").getAll(owner);
    await finish(transaction);
    return (request.result as Entry[]).sort((a, b) => a.createdAt - b.createdAt);
  }

  async function add(entry: Entry, prepare?: (pending: Entry[]) => Entry) {
    const db = await database();
    const transaction = db.transaction(STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(STORE);
    let saved = entry;
    let rejected: unknown;
    if (prepare) {
      const request = store.index("owner").getAll(entry.owner);
      request.onsuccess = () => {
        try {
          saved = prepare(request.result as Entry[]);
          store.add(saved);
        } catch (error) {
          rejected = error;
          transaction.abort();
        }
      };
    } else {
      store.add(entry);
    }
    try { await finish(transaction); }
    catch (error) { throw rejected ?? error; }
    return saved;
  }

  // A different tab may already have advanced or removed this operation.
  async function update(entry: Entry, changes: Partial<Entry> | null) {
    const db = await database();
    const transaction = db.transaction(STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(STORE);
    const key = [entry.owner, entry[keyField] as IDBValidKey];
    const request = store.get(key);
    let updated = false;
    const next = changes && { ...entry, ...changes, revision: entry.revision + 1 };
    request.onsuccess = () => {
      const stored = request.result as Entry | undefined;
      if (stored?.id !== entry.id || stored.revision !== entry.revision) return;
      updated = true;
      if (next) store.put(next);
      else store.delete(key);
    };
    await finish(transaction);
    return { updated, next };
  }

  return { list, add, update };
}
