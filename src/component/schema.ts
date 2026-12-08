import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import { invitationState, jsonValue } from "./validators.js";

/**
 * Sandboxed table — the invitation's own concern. A `tokenHash` is the
 * SHA-256 digest of a client-minted single-use secret; the host hands the raw
 * token to the invitee (out of band — email, link) and the invitee redeems it via
 * `accept`. `resourceRef` is the opaque host resource the invite grants access
 * to (an org, a team, a workspace); `role`/`payload` are opaque host data
 * carried through to the host on accept. `state` tracks the lifecycle and
 * `expiresAt` the TTL.
 *
 * Indexes serve token redemption/lookup (`by_token_hash`), the pending-per-resource
 * listing (`by_resource_state`), the TTL expiry sweep over open invites
 * (`by_state_expires`), and the terminal retention sweep
 * (`by_state_created`, oldest-first).
 *
 * The component holds no membership. It stores only a deterministic token digest,
 * returns the raw token once on issue, and returns the grant to the host on acceptance.
 */
export default defineSchema({
  invitations: defineTable({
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
    // Deprecated: migration-only raw token for rows written before hashed storage.
    token: v.optional(v.string()),
    tokenHash: v.optional(v.string()),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_token", ["token"])
    .index("by_resource_state", ["resourceRef", "state", "createdAt"])
    .index("by_state_expires", ["state", "expiresAt"])
    .index("by_state_created", ["state", "createdAt"]),
});
