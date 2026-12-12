import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { loadMemory, saveMemory } from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

// #4447: auto-default project key from bus namespace and unambiguous short-name
// fallback. No sleeps: all assertions are synchronous on the return value.

const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
} as unknown as Env;
const AGENT = { name: "Scout", version: "1.0" } as never;

async function person(name: string): Promise<Member> {
  const { userId } = await login(`${name}-${tag}@x.com`, "member");
  return (await getUser(env, userId)) as Member;
}

const WORDS = [
  "quantum",
  "nebula",
  "vertex",
  "prism",
  "helix",
  "orbit",
  "quasar",
  "zenith",
  "flux",
  "nova",
];
let wordIdx = 0;
const uniq = () => {
  const w = WORDS[wordIdx++ % WORDS.length] as string;
  return { title: `${w}${wordIdx}x`, summary: `${w}${wordIdx}y` };
};

const save = (
  u: Member,
  o: {
    title: string;
    summary?: string;
    body?: string;
    project?: string;
    confirmNew?: boolean;
  },
  busNamespace?: string,
) =>
  saveMemory(
    ON,
    u,
    { summary: "a summary", body: "body", confirmNew: true, ...o } as never,
    AGENT,
    undefined,
    { busNamespace },
  );

const load = (u: Member, project?: string, busNamespace?: string) =>
  loadMemory(ON, u, project !== undefined ? { project } : {}, undefined, {
    busNamespace,
  });

// ---------------------------------------------------------------- 1. Auto-default from bus namespace

describe("auto-default project from bus namespace", () => {
  it("load_memory without project auto-defaults from busNamespace", async () => {
    const u = await person("ns1");
    const key = "github.com/acme/widgets";
    await save(u, { project: key, ...uniq() });
    const r = await load(u, undefined, key);
    expect(r.project).not.toBeNull();
    expect(r.project?.key).toBe(key);
    expect(r.project?.items.length).toBeGreaterThanOrEqual(1);
  });

  it("load_memory without project and no busNamespace loads global only", async () => {
    const u = await person("ns2");
    const key = "github.com/acme/gadgets";
    await save(u, { project: key, ...uniq() });
    const r = await load(u, undefined, undefined);
    expect(r.project).toBeNull();
  });

  it("explicit project overrides busNamespace", async () => {
    const u = await person("ns3");
    const nsKey = "github.com/acme/alpha";
    const explKey = "github.com/acme/beta";
    await save(u, { project: nsKey, ...uniq() });
    await save(u, { project: explKey, ...uniq() });
    const r = await load(u, explKey, nsKey);
    expect(r.project?.key).toBe(explKey);
  });

  it("save_memory without project auto-defaults from busNamespace", async () => {
    const u = await person("ns4");
    const key = "github.com/acme/delta";
    // First save with explicit project to create the folder.
    await save(u, { project: key, ...uniq() });
    // Second save without project but with busNamespace.
    const r = await save(u, { ...uniq() }, key);
    expect(r.scope).toBe(key);
  });

  it("save_memory with alwaysOn: true does NOT auto-default from busNamespace", async () => {
    const u = await person("ns5");
    const key = "github.com/acme/epsilon";
    await save(u, { project: key, ...uniq() });
    const r = await saveMemory(
      ON,
      u,
      {
        ...uniq(),
        body: "body",
        alwaysOn: true,
        confirmNew: true,
      } as never,
      AGENT,
      undefined,
      { busNamespace: key },
    );
    expect(r.scope).toBe("global");
  });

  it("busNamespace that is not a bound project returns note, no error", async () => {
    const u = await person("ns6");
    const r = await load(u, undefined, "github.com/acme/nonexistent");
    expect(r.project).toBeNull();
    expect(r.note).toContain("No project memory");
  });

  it("updating an existing global item by id without project stays global even when busNamespace is set", async () => {
    const u = await person("ns7");
    const key = "github.com/acme/zeta";
    await save(u, { project: key, ...uniq() });
    // Save a global item (unlinked / explicit global).
    const created = await save(u, { ...uniq() }, undefined);
    expect(created.scope).toBe("global");
    // Now a bus-linked session updates that global item by id without passing project.
    const updated = await saveMemory(
      ON,
      u,
      {
        id: created.id,
        expectedVersion: created.version,
        title: "updated-global-rule",
        summary: "updated summary",
        body: "updated body",
      } as never,
      AGENT,
      undefined,
      { busNamespace: key },
    );
    expect(updated.scope).toBe("global");
    expect(updated.id).toBe(created.id);
  });

  it("save_memory with alwaysOn: false stays global even when busNamespace is set", async () => {
    const u = await person("ns8");
    const key = "github.com/acme/eta";
    await save(u, { project: key, ...uniq() });
    const created = await save(u, { ...uniq() }, undefined);
    const updated = await saveMemory(
      ON,
      u,
      {
        id: created.id,
        expectedVersion: created.version,
        title: "demoted-global",
        summary: "demoted summary",
        body: "body",
        alwaysOn: false,
      } as never,
      AGENT,
      undefined,
      { busNamespace: key },
    );
    expect(updated.scope).toBe("global");
  });

  it("normalizes uppercase busNamespace and safely ignores empty or invalid busNamespace", async () => {
    const u = await person("ns9");
    const key = "github.com/acme/theta";
    await save(u, { project: key, ...uniq() });
    const upper = await load(u, undefined, "  GitHub.com/Acme/Theta  ");
    expect(upper.project?.key).toBe(key);

    const empty = await load(u, undefined, "   ");
    expect(empty.project).toBeNull();

    const invalid = await load(u, undefined, "../evil/path");
    expect(invalid.project).toBeNull();
  });
});

// ---------------------------------------------------------------- 2. Unambiguous short-name fallback

describe("unambiguous short-name fallback", () => {
  it("load_memory resolves an unambiguous short name to the full key", async () => {
    const u = await person("sn1");
    const key = "github.com/acme/gadgetron";
    await save(u, { project: key, ...uniq() });
    const r = await load(u, "gadgetron");
    expect(r.project).not.toBeNull();
    expect(r.project?.key).toBe(key);
  });

  it("save_memory resolves an unambiguous short name", async () => {
    const u = await person("sn2");
    const key = "github.com/acme/vortex";
    await save(u, { project: key, ...uniq() });
    const r = await save(u, { project: "vortex", ...uniq() });
    expect(r.scope).toBe(key);
  });

  it("ambiguous short name (2 matches) keeps literal, returns no-match note", async () => {
    const u = await person("sn3");
    await save(u, { project: "github.com/acme/sparks", ...uniq() });
    await save(u, { project: "github.com/beta/sparks", ...uniq() });
    const r = await load(u, "sparks");
    // "sparks" matches 2 projects — no resolution, returns the literal key.
    expect(r.project).toBeNull();
    expect(r.note).toContain("No project memory");
  });

  it("short name with zero matches keeps literal", async () => {
    const u = await person("sn4");
    const r = await load(u, "nonexistent");
    expect(r.project).toBeNull();
    expect(r.note).toContain("No project memory");
  });

  it("exact match takes precedence over suffix match", async () => {
    const u = await person("sn5");
    // This should not happen with valid ProjectKeys (they are lowercase
    // slash-delimited) but ensures exact always wins.
    const shortKey = "myapp";
    const longKey = "github.com/acme/myapp";
    await save(u, { project: shortKey, ...uniq() });
    await save(u, { project: longKey, ...uniq() });
    const r = await load(u, shortKey);
    expect(r.project).not.toBeNull();
    expect(r.project?.key).toBe(shortKey);
  });

  it("short name containing slash is NOT resolved (kept literal)", async () => {
    const u = await person("sn6");
    await save(u, { project: "github.com/acme/foobar", ...uniq() });
    // A partial path with slash is not a "short name" — kept as-is.
    const r = await load(u, "acme/foobar");
    // "acme/foobar" is not an exact match; since it contains '/', no suffix
    // fallback runs. It stays literal, returns no-match.
    expect(r.project).toBeNull();
    expect(r.note).toContain("No project memory");
  });
});

// ---------------------------------------------------------------- 3. Cross-user isolation

describe("cross-user isolation in short-name fallback", () => {
  it("another user's project ending in the same short name never causes a match or ambiguity", async () => {
    const alice = await person("iso1a");
    const bob = await person("iso1b");
    // Alice has one project; Bob has a different one with the same last segment.
    await save(alice, { project: "github.com/acme/phantom", ...uniq() });
    await save(bob, { project: "github.com/beta/phantom", ...uniq() });
    // Alice resolves "phantom" unambiguously — Bob's project is invisible.
    const rAlice = await load(alice, "phantom");
    expect(rAlice.project?.key).toBe("github.com/acme/phantom");
    // Bob resolves "phantom" unambiguously — Alice's project is invisible.
    const rBob = await load(bob, "phantom");
    expect(rBob.project?.key).toBe("github.com/beta/phantom");
  });
});
