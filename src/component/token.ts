import { ConvexError } from "convex/values";

const encoder = new TextEncoder();
const MAX_TOKEN_LENGTH = 512;

/** Whether `token` has a storable length: 1 to 512 characters. */
export function isValidToken(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH;
}

/** Throw `ConvexError({ code: "INVALID_TOKEN" })` unless `token` is 1 to 512 characters. */
export function validateToken(token: string): void {
  if (!isValidToken(token)) {
    throw new ConvexError({
      code: "INVALID_TOKEN",
      message: `token must be between 1 and ${MAX_TOKEN_LENGTH} characters`,
    });
  }
}

/** Deterministic SHA-256 digest used for bearer-token lookup without storing raw credentials. */
export async function tokenDigest(token: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(token)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
