/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import schema from "./schema.js";
import { tokenDigest } from "./token.js";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  return convexTest(schema, modules);
}

const max = "x".repeat(256);
const over = "x".repeat(257);
const page = { numItems: 10, cursor: null };

function issueArgs(overrides: Record<string, string>) {
  return {
    token: "tok",
    resourceRef: "org",
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

async function expectInvalidArgument(call: Promise<unknown>): Promise<void> {
  const error: unknown = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).toMatchObject({
    data: {
      code: "INVALID_ARGUMENT",
      message: expect.stringMatching(/at most 256 characters/),
    },
  });
}

describe("host reference length cap", () => {
  test("exactly 256 characters is accepted for every reference", async () => {
    const t = setup();
    await t.mutation(
      api.mutations.issue,
      issueArgs({ resourceRef: max, inviterRef: max, inviteeRef: max }),
    );
    expect(
      await t.mutation(api.mutations.accept, { token: "tok", acceptedBy: max }),
    ).toMatchObject({ resourceRef: max });
    expect(
      await t.query(api.queries.getByToken, { token: "tok" }),
    ).toMatchObject({
      inviterRef: max,
      inviteeRef: max,
      acceptedBy: max,
      state: "accepted",
    });
  });

  test.each(["resourceRef", "inviterRef", "inviteeRef"])(
    "issue rejects a 257-character %s and writes no row",
    async (field) => {
      const t = setup();
      await expectInvalidArgument(
        t.mutation(api.mutations.issue, issueArgs({ [field]: over })),
      );
      expect(
        await t.run((ctx) => ctx.db.query("invitations").collect()),
      ).toHaveLength(0);
    },
  );

  test("accept rejects a 257-character acceptedBy and leaves the invite pending", async () => {
    const t = setup();
    await t.mutation(api.mutations.issue, issueArgs({}));
    await expectInvalidArgument(
      t.mutation(api.mutations.accept, { token: "tok", acceptedBy: over }),
    );
    const stored = await t.query(api.queries.getByToken, { token: "tok" });
    expect(stored).toMatchObject({ state: "pending" });
    expect(stored).not.toHaveProperty("acceptedBy");
  });

  test("the limit counts UTF-16 code units (string.length), not code points", async () => {
    const emoji = "\u{1F600}";
    const fits = emoji.repeat(128);
    const tooLong = emoji.repeat(129);
    expect(fits.length).toBe(256);
    expect([...tooLong]).toHaveLength(129);
    expect(tooLong.length).toBe(258);
    expect(`${fits}a`.length).toBe(257);

    const t = setup();
    await t.mutation(api.mutations.issue, issueArgs({ resourceRef: fits }));
    await expectInvalidArgument(
      t.mutation(
        api.mutations.issue,
        issueArgs({ token: "tok-2", resourceRef: `${fits}a` }),
      ),
    );
    await expectInvalidArgument(
      t.mutation(
        api.mutations.issue,
        issueArgs({ token: "tok-3", inviteeRef: tooLong }),
      ),
    );
    await expectInvalidArgument(
      t.mutation(api.mutations.accept, {
        token: "tok",
        acceptedBy: `${fits}a`,
      }),
    );
    expect(
      await t.mutation(api.mutations.accept, {
        token: "tok",
        acceptedBy: fits,
      }),
    ).toMatchObject({ resourceRef: fits });
  });
});

describe("rows stored before the cap with longer references", () => {
  const long = "r".repeat(1000);
  const inviter = "i".repeat(600);
  const invitee = "e".repeat(600);

  async function seedOldRow(
    t: ReturnType<typeof setup>,
    token: string,
    times: { createdAt: number; expiresAt: number },
  ) {
    const tokenHash = await tokenDigest(token);
    return t.run((ctx) =>
      ctx.db.insert("invitations", {
        tokenHash,
        resourceRef: long,
        inviterRef: inviter,
        inviteeRef: invitee,
        state: "pending",
        ...times,
      }),
    );
  }

  const live = () => ({
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });

  test("stay readable through getByToken, peek, listPending and listByResourceState", async () => {
    const t = setup();
    await seedOldRow(t, "old", live());
    const refs = {
      resourceRef: long,
      inviterRef: inviter,
      inviteeRef: invitee,
      state: "pending",
    };
    expect(
      await t.query(api.queries.getByToken, { token: "old" }),
    ).toMatchObject(refs);
    expect(
      await t.mutation(api.mutations.peek, { token: "old" }),
    ).toMatchObject(refs);
    const pending = await t.query(api.queries.listPending, {
      resourceRef: long,
      paginationOpts: page,
    });
    expect(pending.page).toHaveLength(1);
    expect(pending.page[0]).toMatchObject(refs);
    const byState = await t.query(api.queries.listByResourceState, {
      resourceRef: long,
      state: "pending",
      paginationOpts: page,
    });
    expect(byState.page[0]).toMatchObject(refs);
  });

  test("can be accepted with a short acceptedBy; the stored refs are kept, not re-validated", async () => {
    const t = setup();
    const id = await seedOldRow(t, "old", live());
    expect(
      await t.mutation(api.mutations.accept, {
        token: "old",
        acceptedBy: "user_1",
      }),
    ).toMatchObject({ resourceRef: long });
    expect(await t.run((ctx) => ctx.db.get("invitations", id))).toMatchObject({
      resourceRef: long,
      inviterRef: inviter,
      inviteeRef: invitee,
      state: "accepted",
      acceptedBy: "user_1",
    });
  });

  test("an oversized acceptedBy is still rejected on an old row", async () => {
    const t = setup();
    await seedOldRow(t, "old", live());
    await expectInvalidArgument(
      t.mutation(api.mutations.accept, { token: "old", acceptedBy: over }),
    );
    expect(
      await t.query(api.queries.getByToken, { token: "old" }),
    ).toMatchObject({
      state: "pending",
    });
  });

  test("can be revoked, keeping the stored refs", async () => {
    const t = setup();
    const id = await seedOldRow(t, "old", live());
    expect(await t.mutation(api.mutations.revoke, { token: "old" })).toBeNull();
    expect(await t.run((ctx) => ctx.db.get("invitations", id))).toMatchObject({
      resourceRef: long,
      inviterRef: inviter,
      state: "revoked",
    });
  });

  test("expire through peek and prune, then prune deletes them past retention", async () => {
    const t = setup();
    const past = {
      createdAt: Date.now() - 120_000,
      expiresAt: Date.now() - 60_000,
    };
    const peeked = await seedOldRow(t, "old-peek", past);
    const swept = await seedOldRow(t, "old-prune", past);

    expect(
      await t.mutation(api.mutations.peek, { token: "old-peek" }),
    ).toMatchObject({
      resourceRef: long,
      state: "expired",
    });
    expect(await t.mutation(api.mutations.prune, { batch: 10 })).toBe(1);
    expect(
      await t.run((ctx) => ctx.db.get("invitations", swept)),
    ).toMatchObject({
      resourceRef: long,
      state: "expired",
    });

    expect(
      await t.mutation(api.mutations.prune, {
        retentionBefore: Date.now(),
        batch: 10,
      }),
    ).toBe(2);
    expect(await t.run((ctx) => ctx.db.get("invitations", peeked))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get("invitations", swept))).toBeNull();
  });

  test("issue still rejects a new invite to the same long resourceRef", async () => {
    const t = setup();
    await seedOldRow(t, "old", live());
    await expectInvalidArgument(
      t.mutation(
        api.mutations.issue,
        issueArgs({ token: "new", resourceRef: long }),
      ),
    );
  });
});

describe("daily sweeps with large rows", () => {
  // 60 rows of about 300 KB hold about 18 MB, more than Convex's 16 MiB read
  // and write limits for one transaction, but still fewer rows than one batch.
  const rows = 60;

  function limitedSetup() {
    return convexTest({ schema, modules, transactionLimits: true });
  }

  async function seedLarge(
    t: ReturnType<typeof limitedSetup>,
    state: "pending" | "accepted",
    count = rows,
    bytes = 300_000,
  ) {
    const createdAt = Date.now() - 1000;
    const payload = { blob: "x".repeat(bytes) };
    // Seed a few rows per transaction so the seeding stays under the limits.
    for (let start = 0; start < count; start += 10) {
      await t.run(async (ctx) => {
        for (let index = start; index < Math.min(start + 10, count); index++) {
          await ctx.db.insert("invitations", {
            tokenHash: await tokenDigest(`large-${index}`),
            resourceRef: "org",
            payload,
            state,
            createdAt,
            expiresAt: createdAt + 1,
          });
        }
      });
    }
  }

  // Read the table a page at a time: all rows at once exceed the read limit.
  async function allRows(t: ReturnType<typeof limitedSetup>) {
    const found: Doc<"invitations">[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await t.run((ctx) =>
        ctx.db.query("invitations").paginate({ numItems: 10, cursor }),
      );
      found.push(...page.page);
      if (page.isDone) return found;
      cursor = page.continueCursor;
    }
  }

  async function states(t: ReturnType<typeof limitedSetup>) {
    return (await allRows(t)).map((row) => row.state);
  }

  test("deletes every terminal row past retention, over several passes", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      await seedLarge(t, "accepted");
      const first = await t.mutation(api.mutations.prune, {
        retentionBefore: Date.now(),
        batch: 200,
      });
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(rows);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await states(t)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("expires every stale pending row, over several passes", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      await seedLarge(t, "pending");
      const first = await t.mutation(api.mutations.prune, { batch: 200 });
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(rows);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await states(t)).toEqual(Array(rows).fill("expired"));
    } finally {
      vi.useRealTimers();
    }
  });

  test("handles rows near Convex's 1 MiB document limit, one or a few per read", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      await seedLarge(t, "accepted", 20, 1_000_000);
      const first = await t.mutation(api.mutations.prune, {
        retentionBefore: Date.now(),
        batch: 200,
      });
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(20);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await states(t)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("migrateLegacyTokens hashes every large legacy row, over several passes", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      // 50 rows (the cron's default batch) of about 400 KB hold about 20 MB.
      const count = 50;
      const payload = { blob: "x".repeat(400_000) };
      for (let start = 0; start < count; start += 10) {
        await t.run(async (ctx) => {
          for (let index = start; index < start + 10; index++) {
            await ctx.db.insert("invitations", {
              token: `legacy-${index}`,
              resourceRef: "org",
              payload,
              state: "pending",
              createdAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            });
          }
        });
      }
      // The same call the daily cron makes.
      const first = await t.mutation(api.mutations.migrateLegacyTokens, {});
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(count);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stored = await allRows(t);
      expect(stored.map((row) => row.token)).toEqual(Array(count).fill(undefined));
      const expected = await Promise.all(
        Array.from({ length: count }, (_, index) => tokenDigest(`legacy-${index}`)),
      );
      expect(stored.map((row) => row.tokenHash).sort()).toEqual(expected.sort());
    } finally {
      vi.useRealTimers();
    }
  });
});
