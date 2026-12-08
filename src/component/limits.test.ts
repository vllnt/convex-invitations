/// <reference types="vite/client" />
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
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
const page = { cursor: null, numItems: 10 };

function live() {
  return { createdAt: Date.now(), expiresAt: Date.now() + 60_000 };
}

function limitedSetup() {
  return convexTest({ modules, schema, transactionLimits: true });
}

// Read the table a page at a time: all rows at once exceed the read limit.
async function allRows(t: ReturnType<typeof limitedSetup>) {
  const read = async (
    cursor: null | string,
    found: Doc<"invitations">[],
  ): Promise<Doc<"invitations">[]> => {
    const page = await t.run((ctx) =>
      ctx.db.query("invitations").paginate({ cursor, numItems: 10 }),
    );
    const all = [...found, ...page.page];
    return page.isDone ? all : read(page.continueCursor, all);
  };
  return read(null, []);
}

async function states(t: ReturnType<typeof limitedSetup>) {
  const found = await allRows(t);
  return found.map((row) => row.state);
}

function issueArgs(overrides: Record<string, string>) {
  return {
    expiresAt: Date.now() + 60_000,
    resourceRef: "org",
    token: "tok",
    ...overrides,
  };
}

async function expectInvalidArgument(call: Promise<unknown>): Promise<void> {
  const error: unknown = await call.then(
    () => "resolved",
    (error_: unknown) => error_,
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
      issueArgs({ inviteeRef: max, inviterRef: max, resourceRef: max }),
    );
    expect(
      await t.mutation(api.mutations.accept, { acceptedBy: max, token: "tok" }),
    ).toMatchObject({ resourceRef: max });
    expect(
      await t.query(api.queries.getByToken, { token: "tok" }),
    ).toMatchObject({
      acceptedBy: max,
      inviteeRef: max,
      inviterRef: max,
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
      t.mutation(api.mutations.accept, { acceptedBy: over, token: "tok" }),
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
    expect(Array.from(tooLong)).toHaveLength(129);
    expect(tooLong.length).toBe(258);
    expect(`${fits}a`.length).toBe(257);

    const t = setup();
    await t.mutation(api.mutations.issue, issueArgs({ resourceRef: fits }));
    await expectInvalidArgument(
      t.mutation(
        api.mutations.issue,
        issueArgs({ resourceRef: `${fits}a`, token: "tok-2" }),
      ),
    );
    await expectInvalidArgument(
      t.mutation(
        api.mutations.issue,
        issueArgs({ inviteeRef: tooLong, token: "tok-3" }),
      ),
    );
    await expectInvalidArgument(
      t.mutation(api.mutations.accept, {
        acceptedBy: `${fits}a`,
        token: "tok",
      }),
    );
    expect(
      await t.mutation(api.mutations.accept, {
        acceptedBy: fits,
        token: "tok",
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
        inviteeRef: invitee,
        inviterRef: inviter,
        resourceRef: long,
        state: "pending",
        tokenHash,
        ...times,
      }),
    );
  }

  test("stay readable through getByToken, peek, listPending and listByResourceState", async () => {
    const t = setup();
    await seedOldRow(t, "old", live());
    const references = {
      inviteeRef: invitee,
      inviterRef: inviter,
      resourceRef: long,
      state: "pending",
    };
    expect(
      await t.query(api.queries.getByToken, { token: "old" }),
    ).toMatchObject(references);
    expect(
      await t.mutation(api.mutations.peek, { token: "old" }),
    ).toMatchObject(references);
    const pending = await t.query(api.queries.listPending, {
      paginationOpts: page,
      resourceRef: long,
    });
    expect(pending.page).toHaveLength(1);
    expect(pending.page[0]).toMatchObject(references);
    const byState = await t.query(api.queries.listByResourceState, {
      paginationOpts: page,
      resourceRef: long,
      state: "pending",
    });
    expect(byState.page[0]).toMatchObject(references);
  });

  test("can be accepted with a short acceptedBy; the stored refs are kept, not re-validated", async () => {
    const t = setup();
    const id = await seedOldRow(t, "old", live());
    expect(
      await t.mutation(api.mutations.accept, {
        acceptedBy: "user_1",
        token: "old",
      }),
    ).toMatchObject({ resourceRef: long });
    expect(await t.run((ctx) => ctx.db.get("invitations", id))).toMatchObject({
      acceptedBy: "user_1",
      inviteeRef: invitee,
      inviterRef: inviter,
      resourceRef: long,
      state: "accepted",
    });
  });

  test("an oversized acceptedBy is still rejected on an old row", async () => {
    const t = setup();
    await seedOldRow(t, "old", live());
    await expectInvalidArgument(
      t.mutation(api.mutations.accept, { acceptedBy: over, token: "old" }),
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
      inviterRef: inviter,
      resourceRef: long,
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
        batch: 10,
        retentionBefore: Date.now(),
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
        issueArgs({ resourceRef: long, token: "new" }),
      ),
    );
  });
});

describe("daily sweeps with large rows", () => {
  // 60 rows of about 300 KB hold about 18 MB, more than Convex's 16 MiB read
  // and write limits for one transaction, but still fewer rows than one batch.
  const rows = 60;

  async function seedLarge(
    t: ReturnType<typeof limitedSetup>,
    state: "accepted" | "pending",
    { bytes = 300_000, count = rows } = {},
  ) {
    const createdAt = Date.now() - 1000;
    const payload = { blob: "x".repeat(bytes) };
    // Seed ten rows per transaction so the seeding stays under the limits.
    for (const chunk of Array.from({ length: Math.ceil(count / 10) }).keys()) {
      const start = chunk * 10;
      await t.run(async (ctx) => {
        const end = Math.min(start + 10, count);
        for (const index of Array.from(
          { length: end - start },
          (_, offset) => start + offset,
        )) {
          await ctx.db.insert("invitations", {
            createdAt,
            expiresAt: createdAt + 1,
            payload,
            resourceRef: "org",
            state,
            tokenHash: await tokenDigest(`large-${index}`),
          });
        }
      });
    }
  }

  test("deletes every terminal row past retention, over several passes", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      await seedLarge(t, "accepted");
      const first = await t.mutation(api.mutations.prune, {
        batch: 200,
        retentionBefore: Date.now(),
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
      expect(await states(t)).toEqual(
        Array.from({ length: rows }).fill("expired"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("handles rows near Convex's 1 MiB document limit, one or a few per read", async () => {
    vi.useFakeTimers();
    try {
      const t = limitedSetup();
      await seedLarge(t, "accepted", { bytes: 1_000_000, count: 20 });
      const first = await t.mutation(api.mutations.prune, {
        batch: 200,
        retentionBefore: Date.now(),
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
      for (const chunk of Array.from({ length: count / 10 }).keys()) {
        await t.run(async (ctx) => {
          for (const offset of Array.from({ length: 10 }).keys()) {
            const index = chunk * 10 + offset;
            await ctx.db.insert("invitations", {
              createdAt: Date.now(),
              expiresAt: Date.now() + 60_000,
              payload,
              resourceRef: "org",
              state: "pending",
              token: `legacy-${index}`,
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
      expect(stored).toHaveLength(count);
      expect(stored.filter((row) => row.token !== undefined)).toEqual([]);
      const expected = await Promise.all(
        Array.from({ length: count }, (_, index) =>
          tokenDigest(`legacy-${index}`),
        ),
      );
      expect(stored.map((row) => row.tokenHash).sort()).toEqual(
        expected.sort(),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
