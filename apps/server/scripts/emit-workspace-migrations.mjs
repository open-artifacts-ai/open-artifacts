import { readdirSync, readFileSync, writeFileSync } from "node:fs";

// Embed the same files Wrangler applies. Only the shared entry imports this.
const migrations = readdirSync("migrations")
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(`migrations/${name}`, "utf8") }));
writeFileSync(
  "src/multitenant/migrations.gen.json",
  `${JSON.stringify(migrations, null, 2)}\n`,
);
