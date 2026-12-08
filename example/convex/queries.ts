import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import { Invitations } from "../../src/client";
import {
  invitationMetadataView,
  invitationView,
} from "../../src/component/validators";

import { components } from "./_generated/api";
import { query } from "./_generated/server";

/**
 * Host-app wrappers. The host owns auth: resolve identity here, then pass an
 * opaque `resourceRef` and opaque `role`/`payload`/`inviterRef`/`inviteeRef`
 * into the client. The single-use token is minted inside the component and
 * returned to the host to deliver out of band. Time is server-sourced inside
 * the component.
 */
const invites = new Invitations<string, { note: string }>(
  components.invitations,
);

/** A second client on the named `teamInvites` mount — proves mount-safe isolation. */
const teamInvites = new Invitations(components.teamInvites);

/**
 * A strict client that validates role and payload against host parsers — proves
 * the `roleValidator` / `payloadValidator` boundary on write and read.
 */
const strictInvites = new Invitations<"admin" | "member", { seats: number }>(
  components.invitations,
  {
    payloadValidator: (value) => {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as { seats?: unknown }).seats !== "number"
      ) {
        throw new Error("invalid payload: expected { seats: number }");
      }
      return value as { seats: number };
    },
    roleValidator: (value) => {
      if (value !== "admin" && value !== "member") {
        throw new Error("invalid role: expected 'admin' | 'member'");
      }
      return value;
    },
  },
);

const paginated = v.object({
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
});

export const getByToken = query({
  args: { token: v.string() },
  handler: (ctx, a) => invites.getByToken(ctx, a.token),
  returns: v.union(v.null(), invitationView),
});

export const listPending = query({
  args: { paginationOpts: paginationOptsValidator, resourceRef: v.string() },
  handler: (ctx, a) =>
    invites.listPending(ctx, a.resourceRef, a.paginationOpts),
  returns: paginated,
});

export const listByResourceState = query({
  args: {
    paginationOpts: paginationOptsValidator,
    resourceRef: v.string(),
    state: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("revoked"),
      v.literal("expired"),
    ),
  },
  handler: (ctx, a) =>
    invites.listByResourceState(ctx, a.resourceRef, a.state, a.paginationOpts),
  returns: paginated,
});

export const getTeam = query({
  args: { token: v.string() },
  handler: (ctx, a) => teamInvites.getByToken(ctx, a.token),
  returns: v.union(v.null(), invitationView),
});

export const getStrict = query({
  args: { token: v.string() },
  handler: (ctx, a) => strictInvites.getByToken(ctx, a.token),
  returns: v.union(v.null(), invitationView),
});

/**
 * Host-side membership reader — reads the host's own `memberships` table,
 * fully outside the component's sandbox, proving host/component table
 * isolation.
 */
export const getMembership = query({
  args: { resourceRef: v.string(), subjectRef: v.string() },
  handler: async (ctx, { resourceRef, subjectRef }) => {
    const row = await ctx.db
      .query("memberships")
      .withIndex("by_resource_subject", (q) =>
        q.eq("resourceRef", resourceRef).eq("subjectRef", subjectRef),
      )
      .unique();
    return row?.role ?? null;
  },
  returns: v.union(v.null(), v.string()),
});
