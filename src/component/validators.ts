import { type Infer, v } from "convex/values";

import type { Doc } from "./_generated/dataModel.js";

/**
 * Opaque host-owned data stored on an invitation — its `role` and its
 * `payload`. The component never inspects either; both are last-resort
 * arbitrary data, aliased here rather than left bare in function signatures.
 * The host narrows them at the {@link Invitations} client boundary via the
 * optional `roleValidator` / `payloadValidator` parsers.
 *
 * This is the single documented `v.any()` escape hatch in the component; the
 * lint rule `convex-rules/no-bare-v-any` is satisfied by routing every arbitrary
 * host payload through this alias instead of a bare `v.any()`.
 */
export const jsonValue = v.any();

/** The four lifecycle states an invitation moves through. */
export const invitationState = v.union(
  v.literal("pending"),
  v.literal("accepted"),
  v.literal("revoked"),
  v.literal("expired"),
);

/**
 * Token-free projection of an invitation returned by `listPending` and
 * `listByResourceState`. `resourceRef`, `inviterRef`, `inviteeRef`, `role`, and
 * `payload` are opaque host data — the component stores and returns them without
 * interpreting them.
 */
export const invitationMetadataView = v.object({
  acceptedAt: v.optional(v.number()),
  acceptedBy: v.optional(v.string()),
  createdAt: v.number(),
  expiresAt: v.number(),
  inviteeRef: v.optional(v.string()),
  inviterRef: v.optional(v.string()),
  payload: v.optional(jsonValue),
  resourceRef: v.string(),
  revokedAt: v.optional(v.number()),
  role: v.optional(jsonValue),
  state: invitationState,
});

/**
 * Projection returned by `getByToken` and `peek`: the metadata plus the `token`
 * the caller supplied (echoed back, never read from storage).
 */
export const invitationView = v.object({
  acceptedAt: v.optional(v.number()),
  acceptedBy: v.optional(v.string()),
  createdAt: v.number(),
  expiresAt: v.number(),
  inviteeRef: v.optional(v.string()),
  inviterRef: v.optional(v.string()),
  payload: v.optional(jsonValue),
  resourceRef: v.string(),
  revokedAt: v.optional(v.number()),
  role: v.optional(jsonValue),
  state: invitationState,
  token: v.string(),
});

/** Project a stored invitation row to its public view (drops internal fields). */
export function metadataView(
  invite: Doc<"invitations">,
): Infer<typeof invitationMetadataView> {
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

export function view(
  invite: Doc<"invitations">,
  token: string,
): Infer<typeof invitationView> {
  return { ...metadataView(invite), token };
}
