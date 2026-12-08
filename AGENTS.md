<!-- convex-ai-start -->
This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read `example/convex/_generated/ai/guidelines.md` first** for
important guidelines on how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running `npx convex ai-files install`.
<!-- convex-ai-end -->

That guidelines file is generated and gitignored, so a fresh clone lacks it. Create it with
`pnpm exec convex ai-files install` (needs network, no Convex login), then delete the `CLAUDE.md`,
`.claude/skills/` and `.agents/skills/` it also writes, then `.claude/` if it is now empty, and
`git restore AGENTS.md` (`pnpm check:agents` fails while `CLAUDE.md` or `.claude` exists). If it cannot run, use https://docs.convex.dev/ai and the rules in this file.

# @vllnt/convex-invitations

The invite → accept → expire flow, as a Convex component. A host mutation issues a single-use,
expiring invitation to an opaque resource and gets back a token to hand to the invitee out of band;
the invitee redeems it with `accept` (single-use, returns the grant the host applies); a still-open
invite can be revoked, and an unaccepted invite expires when its TTL elapses. It follows the vllnt
Component Standard (see the `oss-packages` hub `AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants: component name, lifecycle states, TTL, retention, batch size
├── test.ts                # convex-test register() helper
├── client/
│   ├── index.ts           # Invitations<TRole, TPayload> class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
└── component/
    ├── schema.ts           # sandboxed table: invitations {tokenHash?, token? (deprecated, migration-only), resourceRef, role?, inviterRef?, inviteeRef?, payload?, state, createdAt, expiresAt, acceptedAt?, acceptedBy?, revokedAt?}
    ├── convex.config.ts    # defineComponent("invitations")
    ├── mutations.ts        # issue, accept, revoke, peek, migrateLegacyTokens, prune
    ├── queries.ts          # getByToken, listPending, listByResourceState
    ├── validators.ts       # shared validators (invitationState, invitationView, jsonValue)
    ├── guards.ts           # argument guards: ref length cap (MAX_REF_LENGTH), finite/non-NaN times
    ├── token.ts            # token length check (1-512) and SHA-256 tokenDigest
    ├── legacyToken.ts      # raw-token fallback lookup and per-row digest migration for legacy rows
    └── crons.ts            # two daily crons: invitations:prune, invitations:migrate-legacy-tokens
```

Sandboxed table: `invitations` — indexed `by_token_hash` (redemption/lookup), `by_token` (legacy
raw-token rows only, until migrated), `by_resource_state` (pending-per-resource listing + audit),
`by_state_expires` (TTL expiry sweep), and `by_state_created` (retention sweep). No host tables are
touched. The stored `role`/`payload` are opaque to the component; the host narrows them via
`roleValidator`/`payloadValidator` at the client boundary.

## Ownership boundary

**Component owns:**

- The invitation envelope (`invitations` table) — issue, accept, revoke, expire, prune
- Minting the single-use `token` (via the client's `generateToken`) and enforcing its uniqueness
- Server-sourced time — `Date.now()` inside every handler stamps `createdAt`/`acceptedAt`/`revokedAt`; no caller clock
- The lifecycle state machine: `pending → accepted | revoked | expired`, single-use, terminal states final
- TTL enforcement on read (accept/peek) and the daily prune cron (expire stale pendings + delete terminal past retention)

**Host owns:**

- The resource being invited to and its domain meaning (`resourceRef`, `role`, `payload`)
- Auth and authorization — whether a caller may issue, accept, or revoke a given invite
- Delivery of the token (email, link) — the component returns the token, never sends it
- Resolving identity into the opaque `inviterRef`/`inviteeRef`/`acceptedBy` subjects
- Applying the grant on accept (writing a membership, granting a role) — the component returns it, the host persists it
- The stored `role`/`payload` types (`TRole`/`TPayload`) — opaque to the component, narrowed by host validators

**Auth:** the component is completely auth-agnostic. The host resolves identity, decides access, and
gates who may read/deliver the token. There is no built-in scope dimension — the host namespaces its
`resourceRef`s itself, or mounts a second instance (`app.use(component, { name })`) for a static
partition.

## Key design decisions

- **Single-use + terminal states are final (the core invariant):** `accept` and `revoke` reject any
  transition out of `accepted`/`revoked`/`expired` with a coded `ConvexError`. A replayed link or a
  duplicate accept — common with at-least-once delivery — can never double-grant. The single
  check-and-patch in one mutation also means two racing accepts yield exactly one winner.

- **TTL enforced on read, but accept does not flip on expiry:** accepting a past-`expiresAt` invite
  throws `EXPIRED`. A thrown mutation rolls back its own writes, so `accept` does NOT persist a
  `pending → expired` flip (that write would be lost anyway). The non-throwing `peek` mutation and the
  prune cron persist the sweep instead. The invite can never be accepted regardless.

- **`peek` (mutation) vs `getByToken` (query):** a Convex query cannot write, so `getByToken` reports
  the stored `state` as-is (a stale pending may still read `pending`). `peek` is a mutation that flips
  a stale pending to `expired` and returns it — read-time TTL enforcement when the host wants it.

- **Component-minted token, host-supplied generator:** the client mints the token (`crypto.randomUUID`
  by default, overridable via `generateToken`) so the host never has to; uniqueness is enforced in
  `issue` (a collision throws `DUPLICATE_TOKEN`). Only a SHA-256 digest of the token is stored
  (`tokenHash`); the raw token is returned once by `issue`.

- **Typed-generic opaque data, never `v.any()` dumped raw:** `role`/`payload` ride through the single
  documented `jsonValue` alias and are narrowed to `TRole`/`TPayload` by host parsers at the client
  boundary on both write and read — no unchecked cast.

- **`accept` returns the grant; the host applies it:** the component returns `{ resourceRef, role?,
  payload? }` and the host writes its own membership. This keeps the host-table write (which a
  sandboxed component cannot do) on the host side — and is exactly where a future version delegates to
  `@vllnt/convex-memberships`.

- **Bounded prune, retention-before-TTL ordering:** `prune` deletes terminal invites past retention
  FIRST, then flips stale pendings to `expired` — so a row flipped this pass is not also deleted this
  pass (double-count); it is deleted next pass. Bounded per `batch` and by a 4 MiB byte budget
  (so large `role`/`payload` rows stay under Convex's transaction limits), self-reschedules via
  `ctx.scheduler`. Idempotent; the built-in daily cron drives it. Default TTL 7 days, retention 30 days.

- **Backend-only (no `./react` entry):** an invite-management surface is an ordinary reactive
  `useQuery` over the host's own re-exported `getByToken`/`listPending` refs — a dedicated hook would
  wrap the host's `api` with no added value, and the token is delivered by the host, not revealed in a
  client component. Explicit analysis decision; re-run when a real management-surface
  consumer appears.

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by the `convexNode` preset of `@vllnt/eslint-config`).
- Explicit `args` + `returns` on every Convex function.
- Host data via typed generics / host validators — never `v.any()` dumps; `jsonValue` is the documented
  last resort for the stored opaque `role`/`payload`.
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds: statements, branches, functions, lines).
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*`.

## Docs sync

| Changed | Update in the same commit |
|---------|--------------------------|
| Public API (issue/accept/revoke/peek/migrateLegacyTokens/getByToken/listPending/listByResourceState/prune signatures) | README `## API` table, `docs/API.md`, `llms.txt` context |
| Config options / defaults (validators, TTL, retention, generateToken, batch) | README `## API` and `## Limits and gotchas`, `docs/API.md` `## Client` section |
| Schema / table / indexes | `docs/API.md` `## Storage` |
| Error codes | `docs/API.md` → `## Error codes` table, README `## Errors and fixes` table |
| `peerDependencies.convex` version | `llms.txt` context line (`convex@^X.Y.Z`), `docs/API.md` Compatibility line, README `## Compatibility` |
| Lifecycle / state machine | `docs/API.md` mutation sections, Key design decisions above |
| Shipped files (`package.json` `files`, `llms.txt` links) | `pnpm test:package` (also run by `pnpm lint`) |
| Any change | `pnpm generate:llms` to validate the `llms.txt` index (heading and local links) |
| README, `docs/API.md`, `llms.txt`, public exports, error codes | `pnpm test:package`: the docs contract in `scripts/check-documentation.mjs` (sections, API rows, error codes, links) and the README examples, type-checked and run on the packed package |

Grep old values before committing (e.g. after a `peerDependencies.convex` bump, `git grep "1.41.0"` → only the new range survives).

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never turn off a tsconfig flag, add a
local rule override or ignore, or use an inline eslint config to get green. A disable comment is for one line, names
the rule and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is wrong, fix it in
@vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass with zero warnings.
