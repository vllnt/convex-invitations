import { ConvexError } from "convex/values";

/**
 * Longest host reference `issue` and `accept` store, counted in UTF-16 code
 * units (JavaScript `string.length`), so an emoji outside the Basic
 * Multilingual Plane counts as 2. Bounds stored row and index-key size.
 */
export const MAX_REF_LENGTH = 256;

function invalidArgument(
  message: string,
): ConvexError<{ code: string; message: string }> {
  return new ConvexError({ code: "INVALID_ARGUMENT", message });
}

/**
 * Reject a host-supplied reference (`resourceRef`, `acceptedBy`, ...) that is
 * empty or longer than {@link MAX_REF_LENGTH} UTF-16 code units.
 */
export function requireRef(name: string, value: string): void {
  if (value.length === 0) {
    throw invalidArgument(`${name} must not be empty`);
  }
  if (value.length > MAX_REF_LENGTH) {
    throw invalidArgument(
      `${name} must be at most ${String(MAX_REF_LENGTH)} characters (UTF-16 code units)`,
    );
  }
}

/** Reject NaN and +/-Infinity where a concrete timestamp is required. */
export function requireFiniteTime(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw invalidArgument(`${name} must be a finite number`);
  }
}

/** Reject NaN; an infinite cutoff is a deliberate "everything" bound. */
export function requireNotNaN(name: string, value: number): void {
  if (Number.isNaN(value)) {
    throw invalidArgument(`${name} must not be NaN`);
  }
}
