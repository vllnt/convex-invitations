import { ConvexError, getDocumentSize, v } from "convex/values";
import { api } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { mutation } from "./_generated/server.js";
import { DEFAULT_RETENTION_MS } from "../shared.js";
import { migrateLegacyToken, withLegacyTokenFallback } from "./legacyToken.js";
import { requireFiniteTime, requireNotNaN, requireRef } from "./guards.js";
import { tokenDigest, validateToken } from "./token.js";
import { invitationView, jsonValue } from "./validators.js";

const DEFAULT_MIGRATION_BATCH = 50;
const MAX_MIGRATION_BATCH = 100;

/**
 * Issue an invitation to a `resourceRef` and return the single-use `token` the
 * host hands to the invitee (out of band — an email, a link). The invite is
 * inserted `pending` with `createdAt` stamped from the server clock and
 * `expiresAt` set from the caller-resolved TTL (the client computes it from
 * `ttlMs` or passes an absolute `expiresAt`).
 *
 * `token` is host-supplied (the client mints a random one) and must be unique —
 * re-using an existing token throws
 * `ConvexError({ code: "DUPLICATE_TOKEN" })` so a collision can never clobber an
 * open invite. `resourceRef`, `role`, `inviterRef`, `inviteeRef`, and `payload`
 * are opaque host data carried through to acceptance; the component never
 * inspects them.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `resourceRef`, or a
 *   given `inviterRef`/`inviteeRef`, is empty or longer than 256 UTF-16 code
 *   units (JavaScript `string.length`), or `expiresAt` is not finite or not in
 *   the future. No row is written.
 */
export const issue = mutation({
  args: {
    token: v.string(),
    resourceRef: v.string(),
    role: v.optional(jsonValue),
    inviterRef: v.optional(v.string()),
    inviteeRef: v.optional(v.string()),
    payload: v.optional(jsonValue),
    expiresAt: v.number(),
  },
  returns: v.object({ token: v.string(), expiresAt: v.number() }),
  handler: async (ctx, args) => {
    validateToken(args.token);
    requireRef("resourceRef", args.resourceRef);
    if (args.inviterRef !== undefined) requireRef("inviterRef", args.inviterRef);
    if (args.inviteeRef !== undefined) requireRef("inviteeRef", args.inviteeRef);
    requireFiniteTime("expiresAt", args.expiresAt);
    const createdAt = Date.now();
    if (args.expiresAt <= createdAt) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: "expiresAt must be in the future",
      });
    }
    const tokenHash = await tokenDigest(args.token);
    const existingHash = await ctx.db
      .query("invitations")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    const existingLegacy = await ctx.db
      .query("invitations")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (existingHash !== null || existingLegacy !== null) {
      throw new ConvexError({
        code: "DUPLICATE_TOKEN",
        message: `invitation token already exists`,
      });
    }

    await ctx.db.insert("invitations", {
      tokenHash,
      resourceRef: args.resourceRef,
      role: args.role,
      inviterRef: args.inviterRef,
      inviteeRef: args.inviteeRef,
      payload: args.payload,
      state: "pending",
      createdAt,
      expiresAt: args.expiresAt,
    });
    return { token: args.token, expiresAt: args.expiresAt };
  },
});

/**
 * Migrate raw pre-upgrade bearer tokens to SHA-256 digests in bounded batches.
 * Like `prune`, a pass stops at `batch` rows or `PRUNE_BYTE_BUDGET` bytes,
 * whichever comes first, and a full pass schedules the next one.
 */
export const migrateLegacyTokens = mutation({
  args: { batch: v.optional(v.number()) },
  returns: v.number(),
  handler: async (ctx, args) => {
    const batch = args.batch ?? DEFAULT_MIGRATION_BATCH;
    if (
      !Number.isFinite(batch) ||
      !Number.isInteger(batch) ||
      batch < 1 ||
      batch > MAX_MIGRATION_BATCH
    ) {
      throw new ConvexError({
        code: "INVALID_BATCH",
        message: `batch must be an integer between 1 and ${MAX_MIGRATION_BATCH}`,
      });
    }

    // Migrating a row clears its raw token, which moves it out of both
    // `by_token` ranges below, so each read returns rows not yet migrated.
    const pass: PrunePass = { batch, rows: 0, bytes: 0 };
    const migrate = async (invite: Doc<"invitations">) => {
      // Both index ranges select rows whose optional raw token is defined.
      const token = invite.token as string;
      await migrateLegacyToken(ctx.db, invite, await tokenDigest(token));
    };
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_token", (q) => q.eq("token", ""))
          .take(n),
      migrate,
    );
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_token", (q) => q.gt("token", ""))
          .take(n),
      migrate,
    );
    if (isFull(pass)) {
      await ctx.scheduler.runAfter(0, api.mutations.migrateLegacyTokens, { batch });
    }
    return pass.rows;
  },
});

/**
 * Redeem an invitation by its `token` — the single-use accept transaction.
 * Atomically: the invite must exist, be `pending`, and not be past its
 * `expiresAt` as of the server clock. On success it transitions to `accepted`
 * (recording `acceptedAt` and the opaque `acceptedBy` subject) and returns the
 * grant the host applies — `resourceRef` + opaque `role`/`payload`. Because the
 * single check-and-patch runs in one mutation, two racing accepts yield exactly
 * one winner: the second sees a non-`pending` invite and is rejected.
 *
 * A `pending` invite found past its TTL is rejected with `EXPIRED` but NOT
 * flipped here — a thrown mutation rolls back its own writes, so the flip would
 * not persist. The non-throwing `peek` mutation and the prune cron sweep
 * `pending → expired` instead; the TTL is still enforced on read (the stale
 * invite can never be accepted).
 *
 * Only `acceptedBy` is length-checked; the stored refs are not re-validated, so
 * a row written before the 256 limit with a longer ref can still be accepted.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `acceptedBy` is empty
 *   or longer than 256 UTF-16 code units (JavaScript `string.length`); the
 *   invite stays `pending`.
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no invitation has `token`.
 * @throws `ConvexError({ code: "EXPIRED" })` when the invite's TTL has elapsed.
 * @throws `ConvexError({ code: "ALREADY_<STATE>" })` when the invite was already
 *   accepted, revoked, or expired (single-use — a terminal invite cannot be
 *   redeemed again).
 */
export const accept = mutation({
  args: { token: v.string(), acceptedBy: v.string() },
  returns: v.object({
    resourceRef: v.string(),
    role: v.optional(jsonValue),
    payload: v.optional(jsonValue),
  }),
  handler: async (ctx, args) => {
    validateToken(args.token);
    requireRef("acceptedBy", args.acceptedBy);
    const tokenHash = await tokenDigest(args.token);
    const hashed = await ctx.db
      .query("invitations")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    const found = await withLegacyTokenFallback(ctx.db, hashed, args.token);
    if (found === null) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: `invitation not found`,
      });
    }
    const invite = await migrateLegacyToken(ctx.db, found, tokenHash);
    if (invite.state !== "pending") {
      throw new ConvexError({
        code: `ALREADY_${invite.state.toUpperCase()}`,
        message: `invitation is already ${invite.state} and cannot be accepted`,
      });
    }

    const now = Date.now();
    if (invite.expiresAt <= now) {
      throw new ConvexError({
        code: "EXPIRED",
        message: `invitation expired`,
      });
    }

    await ctx.db.patch("invitations", invite._id, {
      state: "accepted",
      acceptedAt: now,
      acceptedBy: args.acceptedBy,
    });
    return {
      resourceRef: invite.resourceRef,
      role: invite.role,
      payload: invite.payload,
    };
  },
});

/**
 * Revoke a still-`pending` invitation by its `token`, transitioning it to
 * `revoked` (recording `revokedAt`). A revoked invite can never be accepted.
 * Already-terminal invites are rejected — revoking is itself a single
 * `pending → revoked` transition, so a revoke racing an accept yields one
 * winner.
 *
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no invitation has `token`.
 * @throws `ConvexError({ code: "ALREADY_<STATE>" })` when the invite is already
 *   accepted, revoked, or expired.
 */
export const revoke = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateToken(args.token);
    const tokenHash = await tokenDigest(args.token);
    const hashed = await ctx.db
      .query("invitations")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    const found = await withLegacyTokenFallback(ctx.db, hashed, args.token);
    if (found === null) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: `invitation not found`,
      });
    }
    const invite = await migrateLegacyToken(ctx.db, found, tokenHash);
    if (invite.state !== "pending") {
      throw new ConvexError({
        code: `ALREADY_${invite.state.toUpperCase()}`,
        message: `invitation is already ${invite.state} and cannot be revoked`,
      });
    }
    await ctx.db.patch("invitations", invite._id, { state: "revoked", revokedAt: Date.now() });
    return null;
  },
});

/**
 * The current view of one invitation by its `token`, or `null` if no such
 * invite is held. Lives in `mutations.ts` (not `queries.ts`) because it flips a
 * `pending` invite found past its TTL to `expired` before returning — unlike
 * `accept`, which rejects a stale invite but cannot persist the flip — so a
 * status check never reports a stale invite as still open.
 */
export const peek = mutation({
  args: { token: v.string() },
  returns: v.union(v.null(), invitationView),
  handler: async (ctx, args) => {
    validateToken(args.token);
    const tokenHash = await tokenDigest(args.token);
    const hashed = await ctx.db
      .query("invitations")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    const found = await withLegacyTokenFallback(ctx.db, hashed, args.token);
    if (found === null) {
      return null;
    }
    const invite = await migrateLegacyToken(ctx.db, found, tokenHash);
    if (invite.state === "pending" && invite.expiresAt <= Date.now()) {
      await ctx.db.patch("invitations", invite._id, { state: "expired" });
      return { ...view(invite, args.token), state: "expired" as const };
    }
    return view(invite, args.token);
  },
});

/** Convex's limit on the size of one document. */
const MAX_DOCUMENT_BYTES = 1024 * 1024;

/**
 * Bytes of invites one `prune` or `migrateLegacyTokens` pass handles before it
 * stops early. Each read asks for at most as many rows as fit in the remaining
 * budget at `MAX_DOCUMENT_BYTES` each (at least one), so a pass reads at most
 * this budget plus one row through its queries, whatever the backend
 * prefetches. Deleting or patching a row reads it again, so the pass reads at
 * most twice that (10 MiB) and writes about that much: under Convex's 16 MiB
 * per-transaction limits, whatever the size of `role` and `payload`.
 */
const PRUNE_BYTE_BUDGET = 4 * 1024 * 1024;

/** Rows and bytes one `prune` or `migrateLegacyTokens` pass has handled, against its budget. */
interface PrunePass {
  batch: number;
  rows: number;
  bytes: number;
}

function isFull(pass: PrunePass): boolean {
  return pass.rows >= pass.batch || pass.bytes >= PRUNE_BYTE_BUDGET;
}

/**
 * Handle rows in index order until the pass is full (`batch` rows or
 * `PRUNE_BYTE_BUDGET` bytes) or no row is left. `take(n)` reads the next `n`
 * rows of the sweep's range; `apply` must move each row out of that range
 * (delete it, change its state, or clear its raw token), so the next `take`
 * reads new rows.
 */
async function sweep(
  pass: PrunePass,
  take: (n: number) => Promise<Doc<"invitations">[]>,
  apply: (row: Doc<"invitations">) => Promise<void>,
): Promise<void> {
  while (!isFull(pass)) {
    const fits = Math.floor((PRUNE_BYTE_BUDGET - pass.bytes) / MAX_DOCUMENT_BYTES);
    const n = Math.min(pass.batch - pass.rows, Math.max(1, fits));
    const rows = await take(n);
    for (const row of rows) {
      await apply(row);
      pass.rows += 1;
      pass.bytes += getDocumentSize(row);
    }
    if (rows.length < n) return;
  }
}

/**
 * Sweep up to `batch` invitations in two passes, oldest first. First — the
 * retention sweep — terminal invites whose `createdAt < retentionBefore` are
 * deleted (via `by_state_created` across `accepted`/`revoked`/`expired`). Then,
 * with whatever batch budget remains — the TTL sweep — `pending` invites whose
 * `expiresAt < before` are flipped to `expired` (via `by_state_expires`).
 *
 * Retention runs before TTL deliberately: a `pending` invite flipped to
 * `expired` this pass would otherwise re-qualify for the retention delete in the
 * same pass and be double-counted. Flipping last leaves the freshly-expired rows
 * for the NEXT pass (where `createdAt < retentionBefore` still holds), so each
 * invite is touched once per pass.
 *
 * A pass also stops early once the rows it handled reach `PRUNE_BYTE_BUDGET`
 * bytes, so large `role` or `payload` values never push it over Convex's
 * per-transaction read or write limits.
 *
 * `before` and `retentionBefore` default to the server clock. If a full batch
 * (or the byte budget) was used there may be more, so the sweep
 * self-reschedules through `ctx.scheduler` until a short pass signals the tail
 * is clean. Idempotent — only ever deletes already-terminal, past-retention
 * rows and expires already-stale pending invites. Returns the total touched (deleted + expired)
 * in this pass. The built-in daily cron drives this automatically.
 */
export const prune = mutation({
  args: {
    before: v.optional(v.number()),
    retentionBefore: v.optional(v.number()),
    batch: v.number(),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    if (!Number.isFinite(args.batch) || !Number.isInteger(args.batch) || args.batch < 1 || args.batch > 500) {
      throw new ConvexError({
        code: "INVALID_BATCH",
        message: "batch must be an integer between 1 and 500",
      });
    }
    if (args.before !== undefined) requireNotNaN("before", args.before);
    if (args.retentionBefore !== undefined) requireNotNaN("retentionBefore", args.retentionBefore);
    const now = Date.now();
    const before = args.before ?? now;
    const retentionBefore = args.retentionBefore ?? now - DEFAULT_RETENTION_MS;

    // Retention sweep: the three terminal states, queried explicitly (no
    // query-in-loop), each consuming whatever row and byte budget the earlier
    // sweeps left.
    const pass: PrunePass = { batch: args.batch, rows: 0, bytes: 0 };
    const remove = (row: Doc<"invitations">) =>
      ctx.db.delete("invitations", row._id);
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_state_created", (q) =>
            q.eq("state", "accepted").lt("createdAt", retentionBefore),
          )
          .take(n),
      remove,
    );
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_state_created", (q) =>
            q.eq("state", "revoked").lt("createdAt", retentionBefore),
          )
          .take(n),
      remove,
    );
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_state_created", (q) =>
            q.eq("state", "expired").lt("createdAt", retentionBefore),
          )
          .take(n),
      remove,
    );

    // TTL sweep: flip stale pending invites with the remaining budget.
    await sweep(
      pass,
      (n) =>
        ctx.db
          .query("invitations")
          .withIndex("by_state_expires", (q) =>
            q.eq("state", "pending").lt("expiresAt", before),
          )
          .take(n),
      (row) => ctx.db.patch("invitations", row._id, { state: "expired" }),
    );

    if (isFull(pass)) {
      await ctx.scheduler.runAfter(0, api.mutations.prune, {
        before,
        retentionBefore,
        batch: args.batch,
      });
    }
    return pass.rows;
  },
});

/** Project a stored invitation row to its public view (drops internal fields). */
function view(invite: {
  resourceRef: string;
  role?: unknown;
  inviterRef?: string;
  inviteeRef?: string;
  payload?: unknown;
  state: "pending" | "accepted" | "revoked" | "expired";
  createdAt: number;
  expiresAt: number;
  acceptedAt?: number;
  acceptedBy?: string;
  revokedAt?: number;
}, token: string) {
  return {
    token,
    resourceRef: invite.resourceRef,
    role: invite.role,
    inviterRef: invite.inviterRef,
    inviteeRef: invite.inviteeRef,
    payload: invite.payload,
    state: invite.state,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    acceptedAt: invite.acceptedAt,
    acceptedBy: invite.acceptedBy,
    revokedAt: invite.revokedAt,
  };
}
