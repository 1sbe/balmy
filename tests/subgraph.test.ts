import { describe, expect, test } from "bun:test";
import { GraphQLError } from "graphql";
import { serveSubgraph } from "../lib/subgraph";

// Exercises the federation helper over HTTP with a tiny stub entity.
describe("serveSubgraph", () => {
  const port = 45871;
  serveSubgraph({
    name: "test",
    port,
    sdl: `type Thing @key(fields: "id") { id: ID! label: String! } type Query { ping: String! expectedError: String unexpectedError: String }`,
    entities: ["Thing"],
    resolvers: {
      Query: {
        ping: () => "pong",
        expectedError: () => { throw new GraphQLError("Yahoo Finance returned HTTP 429 for AAPL"); },
        unexpectedError: () => { throw new Error("private internal detail"); },
      },
      Thing: { __resolveReference: (ref: { id: string }) => ({ id: ref.id, label: `thing-${ref.id}` }) },
    },
  });

  const gql = async (query: string) =>
    (await (await fetch(`http://localhost:${port}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    })).json()) as any;

  test("serves regular queries", async () => {
    expect((await gql("{ ping }")).data.ping).toBe("pong");
  });

  test("reports expected failures but masks unexpected internal errors", async () => {
    expect((await gql("{ expectedError }")).errors[0].message).toContain("HTTP 429");
    expect((await gql("{ unexpectedError }")).errors[0].message).toBe("Unexpected error.");
  });

  test("exposes the SDL for composition", async () => {
    const sdl = (await gql("{ _service { sdl } }")).data._service.sdl as string;
    expect(sdl).toContain("type Thing @key");
  });

  test("resolves entity representations via __resolveReference", async () => {
    const r = await gql(`{ _entities(representations: [{__typename: "Thing", id: "7"}]) { ... on Thing { id label } } }`);
    expect(r.data._entities).toEqual([{ id: "7", label: "thing-7" }]);
  });
});
