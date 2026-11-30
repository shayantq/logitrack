import { ApiError, authFetch, errorMessage } from "@/api/client";

type DescriptorJson = Omit<PublicKeyCredentialDescriptor, "id"> & { id: string };
type CreationOptions = Omit<PublicKeyCredentialCreationOptions, "challenge" | "user" | "excludeCredentials"> & {
  challenge: string;
  user: Omit<PublicKeyCredentialUserEntity, "id"> & { id: string };
  excludeCredentials?: DescriptorJson[];
};
type RequestOptions = Omit<PublicKeyCredentialRequestOptions, "challenge" | "allowCredentials"> & {
  challenge: string;
  allowCredentials?: DescriptorJson[];
};

export type SavedPasskey = { id: number; name: string; created_at: string; last_used_at: string | null };
type Reauthentication = { password: string; code: string };

export const supportsPasskeys = () => window.isSecureContext && typeof PublicKeyCredential !== "undefined" && !!navigator.credentials;

function decode(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function encode(value: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const descriptor = (value: DescriptorJson): PublicKeyCredentialDescriptor => ({ ...value, id: decode(value.id) });

function requestInit(payload: unknown): RequestInit {
  return { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "pasineh" },
    body: JSON.stringify(payload) };
}

async function read<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(errorMessage(payload), response.status);
  return payload as T;
}

async function requestCredential<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError") {
      throw new Error("تأیید گذرکلید انجام نشد یا مهلت درخواست تمام شد.");
    }
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      throw new Error("این گذرکلید از قبل برای حساب ثبت شده است.");
    }
    throw error;
  }
}

export async function listPasskeys() {
  return read<{ available: boolean; items: SavedPasskey[] }>(await authFetch("/auth/passkeys"));
}

export async function registerPasskey(name: string, confirmation: Reauthentication) {
  const options = await read<CreationOptions>(await authFetch("/auth/passkeys/registration/options", requestInit(confirmation)));
  const credential = await requestCredential(() => navigator.credentials.create({ publicKey: {
    ...options,
    challenge: decode(options.challenge),
    user: { ...options.user, id: decode(options.user.id) },
    excludeCredentials: options.excludeCredentials?.map(descriptor),
  } }));
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse)) {
    throw new Error("مرورگر تأیید ثبت گذرکلید را برنگرداند.");
  }
  return read<SavedPasskey>(await authFetch("/auth/passkeys/registration/verify", requestInit({
    name, challenge: options.challenge, credential: {
      id: credential.id, rawId: encode(credential.rawId), type: credential.type,
      response: { clientDataJSON: encode(credential.response.clientDataJSON), attestationObject: encode(credential.response.attestationObject) },
    },
  })));
}

export async function revokePasskey(id: number, confirmation: Reauthentication) {
  await read<void>(await authFetch(`/auth/passkeys/${id}/revoke`, requestInit(confirmation)));
}

export async function preparePasskeyLogin(username: string, password: string) {
  const options = await read<RequestOptions>(await fetch("/auth/passkeys/login/options", requestInit({ username, password })));
  const credential = await requestCredential(() => navigator.credentials.get({ publicKey: {
    ...options,
    challenge: decode(options.challenge),
    allowCredentials: options.allowCredentials?.map(descriptor),
  } }));
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) {
    throw new Error("مرورگر تأیید گذرکلید را برنگرداند.");
  }
  const response = credential.response;
  return { username, challenge: options.challenge, credential: {
    id: credential.id, rawId: encode(credential.rawId), type: credential.type,
    response: { clientDataJSON: encode(response.clientDataJSON), authenticatorData: encode(response.authenticatorData),
      signature: encode(response.signature), userHandle: response.userHandle ? encode(response.userHandle) : null },
  } };
}

export function verifyPasskeyLogin(prepared: Awaited<ReturnType<typeof preparePasskeyLogin>>, remember: boolean) {
  return fetch("/auth/passkeys/login/verify", requestInit({ ...prepared, remember }));
}
