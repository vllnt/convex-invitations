import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel.js";
import { query } from "./_generated/server.js";
import { withLegacyTokenFallback } from "./legacyToken.js";
import { isValidToken, tokenDigest } from "./token.js";
import {
  invitationMetadataView,
  invitationState,
  invitationView,
} from "./validators.js";

/** Project a stored invitation row to its public view (drops internal fields). */
function metadataView(invite: Doc<"invitations">) {
  const { acceptedAt, acceptedBy, createdAt, expiresAt, inviteeRef } = invite;
  const { inviterRef, payload, resourceRef, revokedAt, role, state } = invite;
  return {
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
    ...(acceptedBy === undefined ? {} : { acceptedBy }),
    createdAt,
    expiresAt,
    ...(inviteeRef === undefined ? {} : { inviteeRef }),
    ...(inviterRef === undefined ? {} : { inviterRef }),
    ...(payload === undefined ? {} : { payload }),
    resourceRef,
    ...(revokedAt === undefined ? {} : { revokedAt }),
    ...(role === undefined ? {} : { role }),
    state,
  };
}

function view(invite: Doc<"invitations">, token: string) {
  return { ...metadataView(invite), token };
}

/**
 * The current view of one invitation by its `token`, or `null` if no such
 * invite is held. This is a pure read — it reports the stored `state` as-is and
 * does NOT flip a stale `pending` invite to `expired` (a query cannot write).
 * Read the `expiresAt`/`state` pair, or call the `peek` mutation when you need
 * read-time TTL enforcement.
 */
export const getByToken = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    // No invitation can hold a token of invalid length, so a reactive read with a
    // placeholder value reports "not found" instead of throwing.
    if (!isValidToken(args.token)) return null;
    const tokenHash = await tokenDigest(args.token);
    const hashed = await ctx.db
      .query("invitations")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    const invite = await withLegacyTokenFallback(ctx.db, hashed, args.token);
    return invite === null ? null : view(invite, args.token);
  },
  returns: v.union(v.null(), invitationView),
});

/**
 * Page the still-`pending` invitations for one `resourceRef`, oldest first via
 * the `by_resource_state` index. Takes the standard Convex `paginationOpts` and
 * returns the standard paginated envelope (`page`, `isDone`, `continueCursor`)
 * so the host can render an org's open-invite list reactively. Past-TTL invites
 * may still appear `pending` here until a `peek`/cron sweep flips them;
 * compare `expiresAt` against the clock to hide stale ones in the host UI.
 */
export const listPending = query({
  args: { paginationOpts: paginationOptsValidator, resourceRef: v.string() },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("invitations")
      .withIndex("by_resource_state", (q) =>
        q.eq("resourceRef", args.resourceRef).eq("state", "pending"),
      )
      .order("asc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(metadataView) };
  },
  returns: v.object({
    continueCursor: v.string(),
    isDone: v.boolean(),
    page: v.array(invitationMetadataView),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
});

/**
 * Page invitations for one `resourceRef` in a given `state`, oldest first — the
 * general listing `listPending` specializes. Lets the host render accepted /
 * revoked / expired history for an audit surface.
 */
export const listByResourceState = query({
  args: {
    paginationOpts: paginationOptsValidator,
    resourceRef: v.string(),
    state: invitationState,
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("invitations")
      .withIndex("by_resource_state", (q) =>
        q.eq("resourceRef", args.resourceRef).eq("state", args.state),
      )
      .order("asc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(metadataView) };
  },
  returns: v.object({
    continueCursor: v.string(),
    isDone: v.boolean(),
    page: v.array(invitationMetadataView),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
});
