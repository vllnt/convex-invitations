import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

/** Replace a legacy row's raw `token` with its digest; rows without one are returned unchanged. */
export async function migrateLegacyToken(
  db: MutationCtx["db"],
  invite: Doc<"invitations">,
  tokenHash: string,
): Promise<Doc<"invitations">> {
  if (invite.token === undefined) return invite;
  await db.patch("invitations", invite._id, { token: undefined, tokenHash });
  const { token: _legacyToken, ...migrated } = invite;
  return { ...migrated, tokenHash };
}

/** Return the row found by digest, else look the raw token up among rows not yet migrated. */
export async function withLegacyTokenFallback(
  db: QueryCtx["db"],
  hashed: Doc<"invitations"> | null,
  token: string,
): Promise<Doc<"invitations"> | null> {
  if (hashed !== null) return hashed;
  return db
    .query("invitations")
    .withIndex("by_token", (query) => query.eq("token", token))
    .unique();
}
