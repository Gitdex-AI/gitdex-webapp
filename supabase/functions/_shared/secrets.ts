// Encryption of the store keys users hand over. AES-256-GCM with a key that
// lives in the function's secrets, never in the database or the repository.
// Web Crypto only: runs unchanged on Deno, Workers and Node.
//
// Stored form: "v1.<iv>.<ciphertext>", both base64url. The owner and the row
// are bound in as additional data, so a ciphertext copied to another row or
// another account does not decrypt.

import { GitdexError } from "./errors.ts";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const normal = text.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const binary = atob(normal.padEnd(Math.ceil(normal.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export { toBase64Url };

/** `secret` is 32 random bytes in base64 (e.g. `openssl rand -base64 32`). */
async function importKey(secret: string): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = fromBase64(secret);
  } catch {
    raw = new Uint8Array(0);
  }
  if (raw.length !== 32) throw new Error("GITDEX_GROWTH_KEY must be 32 bytes in base64.");
  return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(secret: string, plaintext: string, binding: string): Promise<string> {
  const key = await importKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(binding) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
}

export async function decryptSecret(secret: string, stored: string, binding: string): Promise<string> {
  const [version, iv, sealed] = stored.split(".");
  if (version !== "v1" || !iv || !sealed) throw new GitdexError("INVALID_STATE", "The stored store key cannot be read. Enter it again on your account page.");
  const key = await importKey(secret);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: new TextEncoder().encode(binding) },
      key,
      fromBase64(sealed),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new GitdexError("INVALID_STATE", "The stored store key cannot be read. Enter it again on your account page.");
  }
}
