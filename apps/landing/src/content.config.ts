import { defineCollection } from "astro:content";
import { glob, type Loader } from "astro/loaders";
import { z } from "astro/zod";
import { docsPlaceholders, fillPlaceholders } from "./lib/placeholders";

// The placeholder list lives in ./lib/placeholders so scripts/site-sync fills
// the same values when it copies the docs to docs.open-artifacts.com.
const PLACEHOLDERS = await docsPlaceholders();
const fill = (body: string) => fillPlaceholders(body, PLACEHOLDERS);
// This wraps the glob loader to fill it in before rendering.
function docsLoader(): Loader {
  const base = glob({ pattern: "**/*.md", base: "./src/content/docs" });
  return {
    name: "docs",
    async load(ctx) {
      const pending: Promise<unknown>[] = [];
      // Start empty: glob skips unchanged files, but a placeholder's value
      // (a limit, the repo URL) can change while the file doesn't.
      ctx.store.clear();
      const store = new Proxy(ctx.store, {
        get(target, key, receiver) {
          if (key !== "set") return Reflect.get(target, key, receiver);
          return (entry: Parameters<typeof target.set>[0]) => {
            if (!entry.body || fill(entry.body) === entry.body)
              return target.set(entry);
            const body = fill(entry.body);
            pending.push(
              ctx
                .renderMarkdown(body)
                .then((rendered) => target.set({ ...entry, body, rendered })),
            );
            return true;
          };
        },
      });
      await base.load({ ...ctx, store });
      await Promise.all(pending);
    },
  };
}

const docs = defineCollection({
  loader: docsLoader(),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    order: z.number(),
  }),
});

// Privacy Policy, Terms and DPA, at /privacy, /terms and /dpa. Plain markdown,
// no placeholders.
const legal = defineCollection({
  loader: glob({ pattern: "*.md", base: "./src/content/legal" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    updated: z.string(),
  }),
});

export const collections = { docs, legal };
