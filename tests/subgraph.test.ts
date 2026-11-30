import { describe, expect, test } from "bun:test";
import { serveSubgraph } from "../lib/subgraph";

// Exercises the federation helper over HTTP with a tiny stub entity.
describe("serveSubgraph", () => {
  const port = 45871;
  serveSubgraph({
    name: "test",
    port,
    sdl: `type Thing @key(fields: "id") { id: ID! label: String! } type Query { ping: String! }`,
    entities: ["Thing"],
    resolvers: {
      Query: { ping: () => "pong" },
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

  test("exposes the SDL for composition", async () => {
    const sdl = (await gql("{ _service { sdl } }")).data._service.sdl as string;
    expect(sdl).toContain("type Thing @key");
  });

  test("resolves entity representations via __resolveReference", async () => {
    const r = await gql(`{ _entities(representations: [{__typename: "Thing", id: "7"}]) { ... on Thing { id label } } }`);
    expect(r.data._entities).toEqual([{ id: "7", label: "thing-7" }]);
  });
});
