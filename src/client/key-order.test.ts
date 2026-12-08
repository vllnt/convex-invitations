import { describe, expect, test } from "vitest";

import { Invitations } from "./index.js";

const raw = {
  acceptedAt: 3,
  acceptedBy: "b",
  createdAt: 1,
  expiresAt: 2,
  inviteeRef: "e",
  inviterRef: "i",
  payload: { p: 1 },
  resourceRef: "r",
  revokedAt: 4,
  role: "admin",
  state: "accepted",
  token: "t",
};
const page = { continueCursor: "c", isDone: true, page: [raw] };

/** A ctx whose component calls return rows the way Convex does: keys sorted. */
const context = {
  runMutation: (reference: unknown) =>
    Promise.resolve(
      reference === "accept"
        ? { payload: { p: 1 }, resourceRef: "r", role: "admin" }
        : raw,
    ),
  runQuery: (reference: unknown) =>
    Promise.resolve(reference === "getByToken" ? raw : page),
};
const component = {
  mutations: { accept: "accept", peek: "peek" },
  queries: { getByToken: "getByToken", listPending: "listPending" },
} as unknown as ConstructorParameters<typeof Invitations>[0];

const metadataOrder = [
  "resourceRef",
  "role",
  "inviterRef",
  "inviteeRef",
  "payload",
  "state",
  "createdAt",
  "expiresAt",
  "acceptedAt",
  "acceptedBy",
  "revokedAt",
];

describe("client views keep their runtime key order", () => {
  const client = new Invitations(component);

  test("getByToken and peek put token first, then the metadata order", async () => {
    const expected = ["token", ...metadataOrder];
    expect(Object.keys((await client.getByToken(context, "t")) ?? {})).toEqual(
      expected,
    );
    expect(Object.keys((await client.peek(context, "t")) ?? {})).toEqual(
      expected,
    );
  });

  test("listPending pages keep the metadata order", async () => {
    const result = await client.listPending(context, "r", {
      // eslint-disable-next-line unicorn/no-null -- PaginationOptions takes `cursor: null` for the first page
      cursor: null,
      numItems: 1,
    });
    expect(result.page.map((row) => Object.keys(row))).toEqual([metadataOrder]);
  });

  test("accept returns resourceRef, role, payload in that order", async () => {
    expect(Object.keys(await client.accept(context, "t", "who"))).toEqual([
      "resourceRef",
      "role",
      "payload",
    ]);
  });
});
