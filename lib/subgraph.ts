import { makeExecutableSchema } from "@graphql-tools/schema";
import { createYoga } from "graphql-yoga";

type Resolvers = Record<string, Record<string, any>>;

// Minimal federation v1 subgraph: exposes _service.sdl and _entities.
// (@apollo/subgraph is CJS and cannot load graphql@17, which is ESM-only.)
export function serveSubgraph(opts: {
  name: string;
  port: number;
  sdl: string;
  entities: string[];
  resolvers: Resolvers;
}) {
  const { name, port, sdl, entities, resolvers } = opts;
  const fullSdl = `
    directive @key(fields: String!) repeatable on OBJECT | INTERFACE
    directive @extends on OBJECT | INTERFACE
    directive @external on FIELD_DEFINITION | OBJECT
    directive @requires(fields: String!) on FIELD_DEFINITION
    directive @provides(fields: String!) on FIELD_DEFINITION
    ${sdl}
  `;
  const schema = makeExecutableSchema({
    typeDefs: `
      ${fullSdl}
      scalar _Any
      type _Service { sdl: String! }
      union _Entity = ${entities.join(" | ")}
      extend type Query {
        _service: _Service!
        _entities(representations: [_Any!]!): [_Entity]!
      }
    `,
    resolvers: {
      ...resolvers,
      _Entity: { __resolveType: (o: any) => o.__typename },
      Query: {
        ...resolvers.Query,
        _service: () => ({ sdl: fullSdl }),
        _entities: (_: unknown, { representations }: { representations: any[] }, ctx: any) =>
          Promise.all(
            representations.map(async (rep) => {
              const resolve = resolvers[rep.__typename]?.__resolveReference;
              const obj = resolve ? await resolve(rep, ctx) : rep;
              return { __typename: rep.__typename, ...obj };
            }),
          ),
      },
    },
  });
  const yoga = createYoga({ schema });
  Bun.serve({ port, fetch: yoga.fetch });
  console.log(`[${name}] http://localhost:${port}/graphql`);
}
