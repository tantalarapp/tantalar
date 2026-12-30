import AjvCompiler from "@fastify/ajv-compiler";

type Check = ((value: unknown, place?: unknown) => unknown) & { errors?: unknown };

/**
 * Prepares the schema of a route at the first request that needs it. The preparation of all
 * routes takes a large part of the start of the server, and one run uses few of them.
 * A test prepares them all at the start, so that it finds a schema with an error.
 */
export function routeSchemas(atStart = process.env["NODE_ENV"] === "test"): AjvCompiler.BuildCompilerFromPool {
  const build = AjvCompiler();
  if (atStart) return build;
  return (schemas, options?) => {
    const compile = build(schemas, options);
    return (route: Parameters<typeof compile>[0]) => {
      let check: Check | undefined;
      // Fastify gives `place` only to a check with `schemaEnv`, and reads `errors` after a refusal.
      const first: Check & { schemaEnv: true } = Object.assign((value: unknown, place?: unknown) => {
        check ??= compile(route) as Check;
        const valid = check(value, place);
        first.errors = check.errors;
        return valid;
      }, { schemaEnv: true as const });
      return first as unknown as ReturnType<typeof compile>;
    };
  };
}
