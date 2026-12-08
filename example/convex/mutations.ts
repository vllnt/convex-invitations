import { v } from "convex/values";

import { Invitations } from "../../src/client";
import { invitationView, jsonValue } from "../../src/component/validators";

import { components } from "./_generated/api";
import { mutation } from "./_generated/server";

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
 * A client with a host-supplied deterministic token generator — proves the
 * `generateToken` option and lets a test force a `DUPLICATE_TOKEN` collision.
 */
const fixedInvites = new Invitations(components.invitations, {
  generateToken: () => "fixed-token",
});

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

const grant = v.object({
  payload: v.optional(jsonValue),
  resourceRef: v.string(),
  role: v.optional(jsonValue),
});

export const issue = mutation({
  args: {
    expiresAt: v.optional(v.number()),
    inviteeRef: v.optional(v.string()),
    inviterRef: v.optional(v.string()),
    payload: v.optional(v.object({ note: v.string() })),
    resourceRef: v.string(),
    role: v.optional(v.string()),
    ttlMs: v.optional(v.number()),
  },
  handler: (ctx, a) =>
    invites.issue(ctx, a.resourceRef, {
      ...(a.expiresAt === undefined ? {} : { expiresAt: a.expiresAt }),
      ...(a.inviteeRef === undefined ? {} : { inviteeRef: a.inviteeRef }),
      ...(a.inviterRef === undefined ? {} : { inviterRef: a.inviterRef }),
      ...(a.payload === undefined ? {} : { payload: a.payload }),
      ...(a.role === undefined ? {} : { role: a.role }),
      ...(a.ttlMs === undefined ? {} : { ttlMs: a.ttlMs }),
    }),
  returns: v.object({ expiresAt: v.number(), token: v.string() }),
});

export const accept = mutation({
  args: { acceptedBy: v.string(), token: v.string() },
  handler: async (ctx, a) => {
    const g = await invites.accept(ctx, a.token, a.acceptedBy);
    // Apply the grant: write the host's own membership table (host glue — the
    // component never touches this table).
    await ctx.db.insert("memberships", {
      resourceRef: g.resourceRef,
      role: typeof g.role === "string" ? g.role : "member",
      subjectRef: a.acceptedBy,
    });
    return g;
  },
  returns: grant,
});

export const revoke = mutation({
  args: { token: v.string() },
  handler: (ctx, a) => invites.revoke(ctx, a.token),
  returns: v.null(),
});

export const peek = mutation({
  args: { token: v.string() },
  handler: (ctx, a) => invites.peek(ctx, a.token),
  returns: v.union(v.null(), invitationView),
});

export const migrateLegacyTokens = mutation({
  args: { batch: v.optional(v.number()) },
  handler: (ctx, args) => invites.migrateLegacyTokens(ctx, args.batch),
  returns: v.number(),
});

export const prune = mutation({
  args: {
    batch: v.optional(v.number()),
    before: v.optional(v.number()),
    retentionBefore: v.optional(v.number()),
  },
  handler: (ctx, a) =>
    invites.prune(ctx, {
      ...(a.batch === undefined ? {} : { batch: a.batch }),
      ...(a.before === undefined ? {} : { before: a.before }),
      ...(a.retentionBefore === undefined
        ? {}
        : { retentionBefore: a.retentionBefore }),
    }),
  returns: v.number(),
});

/** Named-mount variants — prove a second instance is independent. */
export const issueTeam = mutation({
  args: { resourceRef: v.string() },
  handler: (ctx, a) => teamInvites.issue(ctx, a.resourceRef),
  returns: v.object({ expiresAt: v.number(), token: v.string() }),
});

export const pruneTeam = mutation({
  args: {},
  handler: (ctx) => teamInvites.prune(ctx),
  returns: v.number(),
});

/** Fixed-token variant — deterministic token, used to force a duplicate collision. */
export const issueFixed = mutation({
  args: { resourceRef: v.string() },
  handler: (ctx, a) => fixedInvites.issue(ctx, a.resourceRef),
  returns: v.object({ expiresAt: v.number(), token: v.string() }),
});

/** Strict-client variants — exercise the role/payload validators. */
export const issueStrict = mutation({
  args: {
    payload: jsonValue,
    resourceRef: v.string(),
    role: jsonValue,
  },
  handler: (ctx, a) =>
    strictInvites.issue(ctx, a.resourceRef, {
      payload: a.payload,
      role: a.role,
    }),
  returns: v.object({ expiresAt: v.number(), token: v.string() }),
});

export const acceptStrict = mutation({
  args: { acceptedBy: v.string(), token: v.string() },
  handler: (ctx, a) => strictInvites.accept(ctx, a.token, a.acceptedBy),
  returns: grant,
});
