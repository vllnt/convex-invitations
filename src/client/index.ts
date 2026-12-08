import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  PaginationOptions,
  PaginationResult,
} from "convex/server";

import { DEFAULT_PRUNE_BATCH, DEFAULT_TTL_MS } from "../shared.js";

import type {
  InvitationGrant,
  InvitationMetadata,
  InvitationsOptions,
  InvitationState,
  InvitationView,
  IssueOptions,
  Parser,
} from "./types.js";

/**
 * The component's raw invitation view, before the client narrows opaque host
 * data. `role` and `payload` are `unknown` here; the {@link Invitations} client
 * runs the host validators over them at its typed boundary.
 */
type RawMetadata = {
  acceptedAt?: number;
  acceptedBy?: string;
  createdAt: number;
  expiresAt: number;
  inviteeRef?: string;
  inviterRef?: string;
  payload?: unknown;
  resourceRef: string;
  revokedAt?: number;
  role?: unknown;
  state: InvitationState;
};

type RawView = RawMetadata & { token: string };

/** The component's raw accept grant, before the client narrows opaque host data. */
type RawGrant = { payload?: unknown; resourceRef: string; role?: unknown };

/**
 * The invitations component's function references, as exposed on the host via
 * `components.invitations`. The host's stored `role`/`payload` are opaque here
 * (`unknown`); the {@link Invitations} client narrows them at its own typed
 * boundary.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; switching to a type alias changes the .d.ts
export interface InvitationsComponent {
  mutations: {
    accept: FunctionReference<
      "mutation",
      "internal",
      { acceptedBy: string; token: string },
      RawGrant
    >;
    issue: FunctionReference<
      "mutation",
      "internal",
      {
        expiresAt: number;
        inviteeRef?: string;
        inviterRef?: string;
        payload?: unknown;
        resourceRef: string;
        role?: unknown;
        token: string;
      },
      { expiresAt: number; token: string }
    >;
    migrateLegacyTokens: FunctionReference<
      "mutation",
      "internal",
      { batch?: number },
      number
    >;
    peek: FunctionReference<
      "mutation",
      "internal",
      { token: string },
      null | RawView
    >;
    prune: FunctionReference<
      "mutation",
      "internal",
      { batch: number; before?: number; retentionBefore?: number },
      number
    >;
    revoke: FunctionReference<"mutation", "internal", { token: string }, null>;
  };
  queries: {
    getByToken: FunctionReference<
      "query",
      "internal",
      { token: string },
      null | RawView
    >;
    listByResourceState: FunctionReference<
      "query",
      "internal",
      {
        paginationOpts: PaginationOptions;
        resourceRef: string;
        state: InvitationState;
      },
      PaginationResult<RawMetadata>
    >;
    listPending: FunctionReference<
      "query",
      "internal",
      { paginationOpts: PaginationOptions; resourceRef: string },
      PaginationResult<RawMetadata>
    >;
  };
}

type RunQueryCtx = {
  runQuery<TQuery extends FunctionReference<"query", "internal">>(
    reference: TQuery,
    args: FunctionArgs<TQuery>,
  ): Promise<FunctionReturnType<TQuery>>;
};

type RunMutationCtx = {
  runMutation<TMutation extends FunctionReference<"mutation", "internal">>(
    reference: TMutation,
    args: FunctionArgs<TMutation>,
  ): Promise<FunctionReturnType<TMutation>>;
};

/** `createdAt` then `expiresAt`, spread after `state` so a view keeps its runtime key order. */
function lifetime(raw: { createdAt: number; expiresAt: number }): {
  createdAt: number;
  expiresAt: number;
} {
  return { createdAt: raw.createdAt, expiresAt: raw.expiresAt };
}

/**
 * Consumer-facing client for the invitation flow — issue → accept → expire. A
 * host mutation `issue`s an invitation to an opaque `resourceRef` (an org, a
 * team, a workspace) and gets back a single-use `token` to hand to the invitee
 * out of band (an email, a link); the invitee redeems it with `accept`, which
 * consumes the invite (single-use) and returns the grant the host applies. A
 * still-open invite can be `revoke`d, and an unaccepted invite `expire`s when
 * its TTL elapses (enforced on read and by a daily cron). The host owns meaning
 * and auth — it resolves identity, decides who may issue/accept, and passes
 * opaque `resourceRef`/`inviterRef`/`inviteeRef` refs plus arbitrary
 * `role`/`payload` data the component stores without inspecting. Pass
 * `roleValidator` / `payloadValidator` to narrow that opaque data to
 * `TRole` / `TPayload` at the boundary — there is no unchecked cast.
 *
 * Only a SHA-256 digest of each token is stored; `issue` returns the raw bearer
 * token once, and no method can recover it later.
 *
 * @typeParam TRole - The host's role type to grant on accept (defaults to `unknown`).
 * @typeParam TPayload - The host's opaque invite payload type (defaults to `unknown`).
 *
 * @example
 * ```ts
 * const invites = new Invitations(components.invitations, {
 *   ttlMs: 1000 * 60 * 60 * 24 * 3, // 3-day links
 *   roleValidator: (value) => {
 *     if (value !== "admin" && value !== "member") throw new Error("Invalid role");
 *     return value;
 *   },
 * });
 * const { token } = await invites.issue(ctx, "org_42", { role: "member", inviterRef: me });
 * // ... invitee later redeems the link:
 * const grant = await invites.accept(ctx, token, invitee);
 * // host applies grant.resourceRef + grant.role (writes a membership)
 * ```
 *
 * @see https://oss.vllnt.com/packages/convex-invitations
 */
export class Invitations<TRole = unknown, TPayload = unknown> {
  private readonly ttlMs: number;
  private readonly generateToken: () => string;
  private readonly roleValidator: Parser<TRole> | undefined;
  private readonly payloadValidator: Parser<TPayload> | undefined;

  constructor(
    private readonly component: InvitationsComponent,
    options: InvitationsOptions<TRole, TPayload> = {},
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.generateToken = options.generateToken ?? (() => crypto.randomUUID());
    this.roleValidator = options.roleValidator;
    this.payloadValidator = options.payloadValidator;
  }

  /** Narrow an opaque value through a host parser; pass `undefined` and unset parsers through. */
  private parse<T>(
    value: unknown,
    parser: Parser<T> | undefined,
  ): T | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (parser === undefined) {
      return value as T;
    }
    return parser(value);
  }

  /** Projects a raw row; the key order is what callers see (Object.keys, JSON), kept as released. */
  private metadata(raw: RawMetadata): InvitationMetadata<TRole, TPayload> {
    const role = this.parse(raw.role, this.roleValidator);
    const payload = this.parse(raw.payload, this.payloadValidator);
    return {
      resourceRef: raw.resourceRef,
      ...(role === undefined ? {} : { role }),
      ...(raw.inviterRef === undefined ? {} : { inviterRef: raw.inviterRef }),
      ...(raw.inviteeRef === undefined ? {} : { inviteeRef: raw.inviteeRef }),
      ...(payload === undefined ? {} : { payload }),
      state: raw.state,
      ...lifetime(raw),
      ...(raw.acceptedAt === undefined ? {} : { acceptedAt: raw.acceptedAt }),
      ...(raw.acceptedBy === undefined ? {} : { acceptedBy: raw.acceptedBy }),
      ...(raw.revokedAt === undefined ? {} : { revokedAt: raw.revokedAt }),
    };
  }

  /** Project a raw component view into the typed, validated client view. */
  private view(raw: RawView): InvitationView<TRole, TPayload> {
    return { token: raw.token, ...this.metadata(raw) };
  }

  /** Project a raw accept grant into the typed, validated grant. */
  private grant(raw: RawGrant): InvitationGrant<TRole, TPayload> {
    const role = this.parse(raw.role, this.roleValidator);
    const payload = this.parse(raw.payload, this.payloadValidator);
    return {
      resourceRef: raw.resourceRef,
      ...(role === undefined ? {} : { role }),
      ...(payload === undefined ? {} : { payload }),
    };
  }

  /**
   * Issue an invitation to `resourceRef` and return the single-use `token` (to
   * hand to the invitee out of band) plus its absolute `expiresAt`. The token is
   * minted by `generateToken` (a UUID by default). Expiry resolves to
   * `opts.expiresAt` if given, else `now + (opts.ttlMs ?? the client default)`.
   * `role`/`payload` are validated against the host validators before storage.
   *
   * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `resourceRef`, or a
   *   given `inviterRef`/`inviteeRef`, is empty or longer than 256 UTF-16 code
   *   units (JavaScript `string.length`), or the resolved `expiresAt` is not
   *   finite or not in the future. Nothing is stored.
   */
  async issue(
    ctx: RunMutationCtx,
    resourceRef: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- published parameter name, shown in the .d.ts and named in README.md and docs/API.md
    opts: IssueOptions<TRole, TPayload> = {},
  ): Promise<{ expiresAt: number; token: string }> {
    const token = this.generateToken();
    const expiresAt = opts.expiresAt ?? Date.now() + (opts.ttlMs ?? this.ttlMs);
    const role = this.parse(opts.role, this.roleValidator);
    const payload = this.parse(opts.payload, this.payloadValidator);
    return ctx.runMutation(this.component.mutations.issue, {
      expiresAt,
      ...(opts.inviteeRef === undefined ? {} : { inviteeRef: opts.inviteeRef }),
      ...(opts.inviterRef === undefined ? {} : { inviterRef: opts.inviterRef }),
      ...(payload === undefined ? {} : { payload }),
      resourceRef,
      ...(role === undefined ? {} : { role }),
      token,
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- TSDoc text that ships in the published .d.ts; kept unchanged in this no-API-change release
  /**
   * Redeem an invitation by its `token` for the opaque `acceptedBy` subject —
   * the single-use accept. Consumes the invite (transitions it to `accepted`)
   * and returns the grant the host applies (`resourceRef` + narrowed
   * `role`/`payload`). Rejects a missing, expired, or already-terminal invite
   * (the component throws a coded `ConvexError`); two racing accepts yield
   * exactly one winner.
   *
   * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `acceptedBy` is
   *   empty or longer than 256 UTF-16 code units (JavaScript `string.length`);
   *   the invite stays `pending`.
   */
  async accept(
    ctx: RunMutationCtx,
    token: string,
    acceptedBy: string,
  ): Promise<InvitationGrant<TRole, TPayload>> {
    const raw = await ctx.runMutation(this.component.mutations.accept, {
      acceptedBy,
      token,
    });
    return this.grant(raw);
  }

  /** Revoke a still-`pending` invitation by its `token`. Rejects an already-terminal invite. */
  revoke(ctx: RunMutationCtx, token: string): Promise<null> {
    return ctx.runMutation(this.component.mutations.revoke, { token });
  }

  /**
   * The current view of one invitation by its `token`, or `null` if no such
   * invite is held — with read-time TTL enforcement: a `pending` invite found
   * past its `expiresAt` is flipped to `expired` and returned as such. Runs as a
   * mutation (it may write that one transition); use {@link getByToken} for a
   * pure reactive read.
   */
  async peek(
    ctx: RunMutationCtx,
    token: string,
  ): Promise<InvitationView<TRole, TPayload> | null> {
    const raw = await ctx.runMutation(this.component.mutations.peek, { token });
    // eslint-disable-next-line unicorn/no-null -- the published return type is `InvitationView | null`; `null` means no such invite
    return raw === null ? null : this.view(raw);
  }

  /** Migrate raw pre-upgrade bearer tokens to hashed storage in bounded batches. */
  migrateLegacyTokens(ctx: RunMutationCtx, batch?: number): Promise<number> {
    return ctx.runMutation(
      this.component.mutations.migrateLegacyTokens,
      batch === undefined ? {} : { batch },
    );
  }

  /**
   * Sweep stale `pending` invites to `expired` and delete terminal invites past
   * retention, in bounded batches oldest-first. `before` (the TTL cutoff) and
   * `retentionBefore` (the deletion cutoff) default to the server clock; `batch`
   * caps each pass and the sweep self-reschedules until the tail is clean.
   * Returns the count touched in the first pass. The built-in daily cron drives
   * this automatically.
   */
  prune(
    ctx: RunMutationCtx,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- published parameter name, shown in the .d.ts and named in README.md and docs/API.md
    opts: { batch?: number; before?: number; retentionBefore?: number } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.prune, {
      batch: opts.batch ?? DEFAULT_PRUNE_BATCH,
      ...(opts.before === undefined ? {} : { before: opts.before }),
      ...(opts.retentionBefore === undefined
        ? {}
        : { retentionBefore: opts.retentionBefore }),
    });
  }

  /**
   * The current view of one invitation by its `token`, or `null` — a pure
   * reactive read (no write). Reports the stored `state` as-is, so a past-TTL
   * invite may still read `pending` until a `peek`/cron sweep flips it;
   * compare `expiresAt` against the clock, or use {@link peek} for read-time TTL.
   */
  async getByToken(
    ctx: RunQueryCtx,
    token: string,
  ): Promise<InvitationView<TRole, TPayload> | null> {
    const raw = await ctx.runQuery(this.component.queries.getByToken, {
      token,
    });
    // eslint-disable-next-line unicorn/no-null -- the published return type is `InvitationView | null`; `null` means no such invite
    return raw === null ? null : this.view(raw);
  }

  /**
   * Page the still-`pending` invitations for one `resourceRef`, oldest first.
   * Returns the standard Convex pagination envelope with each row narrowed to
   * the typed view.
   */
  async listPending(
    ctx: RunQueryCtx,
    resourceRef: string,
    paginationOpts: PaginationOptions,
  ): Promise<PaginationResult<InvitationMetadata<TRole, TPayload>>> {
    const result = await ctx.runQuery(this.component.queries.listPending, {
      paginationOpts,
      resourceRef,
    });
    return { ...result, page: result.page.map((raw) => this.metadata(raw)) };
  }

  /**
   * Page invitations for one `resourceRef` in a given `state`, oldest first —
   * for an accepted/revoked/expired audit surface. Returns the standard Convex
   * pagination envelope with each row narrowed to the typed view.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  async listByResourceState(
    ctx: RunQueryCtx,
    resourceRef: string,
    state: InvitationState,
    paginationOpts: PaginationOptions,
  ): Promise<PaginationResult<InvitationMetadata<TRole, TPayload>>> {
    const result = await ctx.runQuery(
      this.component.queries.listByResourceState,
      { paginationOpts, resourceRef, state },
    );
    return { ...result, page: result.page.map((raw) => this.metadata(raw)) };
  }
}

export {
  type InvitationGrant,
  type InvitationMetadata,
  type InvitationsOptions,
  type InvitationState,
  type InvitationView,
  type IssueOptions,
  type Parser,
} from "./types.js";
