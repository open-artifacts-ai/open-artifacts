import { build } from "astro";

process.env.LANDING_V10 = "true";
await build({});
