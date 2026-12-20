import { expect, it, vi } from "vitest";
import { admit } from "../../src/services/identity.js";
import { eraseMember } from "../../src/services/members.js";

// Isolate existing page and OAuth runtime dependencies. Leave agents unmocked.
vi.mock("../../src/mcp/oauth-api.js", () => ({}));
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

it("loads identity and member services in Node without the Workers runtime", () => {
  expect(admit).toBeTypeOf("function");
  expect(eraseMember).toBeTypeOf("function");
});
