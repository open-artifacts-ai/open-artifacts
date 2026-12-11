import { describe, expect, it } from "vitest";
import { parse } from "../src/index.ts";
import {
  isMemoryProxy,
  isProxy,
  memoryProxyCommand,
  proxyCommand,
} from "../src/steps/machine-proxy.ts";

describe("oa-bus CLI /memory/mcp commands (#1218)", () => {
  it("parses mcp-memory and mcp open-artifacts-memory with optional --instance", () => {
    expect(parse(["mcp-memory"])).toMatchObject({ cmd: "mcp-memory" });
    expect(
      parse(["mcp-memory", "--instance", "https://artifacts.example.com"]),
    ).toMatchObject({
      cmd: "mcp-memory",
      hub: "https://artifacts.example.com",
    });
    expect(
      parse([
        "mcp",
        "open-artifacts-memory",
        "--instance",
        "https://artifacts.example.com",
      ]),
    ).toMatchObject({
      cmd: "mcp-memory",
      hub: "https://artifacts.example.com",
    });
  });

  it("memoryProxyCommand and isMemoryProxy stay distinct from main mcp-artifacts proxy", () => {
    const origin = "https://artifacts.example.com";
    const main = proxyCommand(["/usr/local/bin/oa-bus"], origin);
    const mem = memoryProxyCommand(["/usr/local/bin/oa-bus"], origin, "/tmp/h");

    expect(mem).toEqual({
      command: "/usr/local/bin/oa-bus",
      args: ["mcp-memory", "--instance", origin],
      env: { OA_BUS_HOME: "/tmp/h" },
    });
    expect(isMemoryProxy(mem, origin)).toBe(true);
    expect(isProxy(mem, origin)).toBe(false);
    expect(isMemoryProxy(main, origin)).toBe(false);
    expect(isProxy(main, origin)).toBe(true);
  });
});
