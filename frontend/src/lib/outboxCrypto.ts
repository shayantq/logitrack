import { authFetch } from "@/api/client";
import { accessTokenForRequest, sessionRequest, tokenStore } from "@/auth/session";

export type QueueKind = "delivery" | "picking";
export type QueueKey = { key: CryptoKey; partition: string };
const encode = new TextEncoder();
const keys = new Map<string, Promise<QueueKey>>();
tokenStore.onBoundary(() => keys.clear());

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
}

function importKey(bytes: Uint8Array) {
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function requireQueueSession(revision: number) {
  if (!tokenStore.active(revision)) throw new DOMException("Session changed", "AbortError");
}

export function sessionQueueKey(queue: QueueKind, owner: string, revision: number, publicKey?: string) {
  requireQueueSession(revision);
  const identifier = JSON.stringify([queue, owner, publicKey]);
  const existing = keys.get(identifier);
  if (existing) return existing;

  const request = (async () => {
    const token = await accessTokenForRequest();
    requireQueueSession(revision);
    return sessionRequest(async () => {
      requireQueueSession(revision);
      if (!token) throw new DOMException("Session changed", "AbortError");
      const response = await authFetch("/auth/offline-queue-key", {
        method: "POST",
        signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(10_000) : undefined,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Requested-With": "pasineh",
          "X-Pasineh-Offline-Owner": owner,
        },
        body: JSON.stringify({ queue, legacy_public_key: publicKey }),
      });
      if (!response.ok) throw new Error("Offline queue key is unavailable");
      const { key: encoded, partition } = await response.json() as { key: string; partition: string };
      const key = await importKey(decodeBase64(encoded));
      requireQueueSession(revision);
      return { key, partition };
    });
  })().catch(error => {
    if (keys.get(identifier) === request) keys.delete(identifier);
    throw error;
  });
  keys.set(identifier, request);
  return request;
}

// The server public key lets a signed-out browser protect old drafts without opening or deleting them.
export async function legacyQueueWrapper(queue: QueueKind) {
  const encoded = document.querySelector<HTMLMetaElement>('meta[name="pasineh-offline-wrap-key"]')?.content;
  if (!encoded) throw new Error("Offline queue migration key is unavailable");
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const remote = await crypto.subtle.importKey("raw", decodeBase64(encoded), curve, false, []);
  const local = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const publicKey = base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey)));
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: remote }, local.privateKey, 256);
  const shared = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveBits"]);
  return { publicKey, async forOwner(owner: string): Promise<QueueKey> {
    const derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: "HKDF", hash: "SHA-256", salt: encode.encode("pasineh-offline-migration-v1"), info: encode.encode(`${queue}|${owner}`),
    }, shared, 512));
    return { key: await importKey(derived.subarray(0, 32)), partition: base64Url(derived.subarray(32)) };
  } };
}
