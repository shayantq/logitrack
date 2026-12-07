import { authFetch } from "@/api/client";
import { tokenStore } from "@/auth/session";

const urls = new Set<string>();

export function releasePrivateUrl(url: string) {
  URL.revokeObjectURL(url);
  urls.delete(url);
}

tokenStore.onBoundary(() => {
  for (const url of urls) releasePrivateUrl(url);
});

export function createPrivateUrl(blob: Blob) {
  const url = URL.createObjectURL(blob);
  urls.add(url);
  return url;
}

export async function fetchPrivateUrl(path: string, signal?: AbortSignal): Promise<string | null> {
  const revision = tokenStore.revision();
  const response = await authFetch(path, { signal });
  if (!response.ok) return null;
  const blob = await response.blob();
  if (!tokenStore.active(revision) || signal?.aborted) throw new DOMException("Session changed", "AbortError");
  return createPrivateUrl(blob);
}
