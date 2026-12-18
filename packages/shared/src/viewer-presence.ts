/**
 * Viewer presence: who else has this artifact open (Drive-style faces).
 * Frames ride the R.events socket as `{ type: "presence" }`. Nothing here
 * carries an email, user id, token id, IP or anonId: `key` is an opaque
 * per-artifact value that cannot link a viewer across artifacts.
 */
import { z } from "zod";
import { isId } from "./ids.js";

/** Client ping cadence; the DO answers "pong" without waking. */
export const PRESENCE_PING_MS = 30_000;
/** A `?ping=1` socket with no ping for this long is stale. */
export const PRESENCE_STALE_MS = 60_000;
/** How often the alarm looks for stale sockets. */
export const PRESENCE_SWEEP_MS = 30_000;
/** A closed socket's face stays this long, so a reload does not flicker. */
export const PRESENCE_GRACE_MS = 5_000;
/** Join, leave and expiry frames are coalesced over this window. */
export const PRESENCE_COALESCE_MS = 1_000;
/** An agent counts as present this long after its last touch (and as editing after its last write). */
export const AGENT_PRESENT_MS = 120_000;

/** Session cookie holding the anonymous presence id (app origin). */
export const PRESENCE_COOKIE = "oa_pid";
/** The server treats the cookie value as opaque; anything else is ignored. */
export const PRESENCE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** The per-artifact key shown to clients. */
export const PRESENCE_KEY_RE = /^[A-Za-z0-9_-]{16}$/;
export const PRESENCE_PING = "ping";
export const PRESENCE_PONG = "pong";
export const PRESENCE_PALETTE_SIZE = 9;
export const PRESENCE_NAME_MAX = 80;
export const PRESENCE_ACTIVITY_MAX = 80;
export const PRESENCE_LIST_MAX = 100;

const animal = (id: string, name: string, lucide = false) =>
  ({ id, name, lucide }) as const;

/**
 * Family-friendly animals for anonymous viewers. The 13 with `lucide: true`
 * have an animal icon in lucide-react 1.59.0 (its MouseIcon is the computer
 * mouse, so there is no mouse); the rest are drawn.
 */
export const ANIMALS = [
  animal("bird", "Bird", true),
  animal("bug", "Bug", true),
  animal("cat", "Cat", true),
  animal("dog", "Dog", true),
  animal("fish", "Fish", true),
  animal("panda", "Panda", true),
  animal("rabbit", "Rabbit", true),
  animal("rat", "Rat", true),
  animal("shrimp", "Shrimp", true),
  animal("snail", "Snail", true),
  animal("squirrel", "Squirrel", true),
  animal("turtle", "Turtle", true),
  animal("worm", "Worm", true),
  animal("duck", "Duck"),
  animal("axolotl", "Axolotl"),
  animal("fox", "Fox"),
  animal("owl", "Owl"),
  animal("bear", "Bear"),
  animal("deer", "Deer"),
  animal("horse", "Horse"),
  animal("cow", "Cow"),
  animal("pig", "Pig"),
  animal("sheep", "Sheep"),
  animal("goat", "Goat"),
  animal("lion", "Lion"),
  animal("tiger", "Tiger"),
  animal("giraffe", "Giraffe"),
  animal("elephant", "Elephant"),
  animal("rhino", "Rhino"),
  animal("monkey", "Monkey"),
  animal("koala", "Koala"),
  animal("otter", "Otter"),
  animal("hedgehog", "Hedgehog"),
  animal("penguin", "Penguin"),
  animal("parrot", "Parrot"),
  animal("flamingo", "Flamingo"),
  animal("swan", "Swan"),
  animal("frog", "Frog"),
  animal("dolphin", "Dolphin"),
  animal("whale", "Whale"),
  animal("seal", "Seal"),
  animal("octopus", "Octopus"),
  animal("crab", "Crab"),
  animal("jellyfish", "Jellyfish"),
  animal("butterfly", "Butterfly"),
  animal("bee", "Bee"),
  animal("ladybug", "Ladybug"),
  animal("raccoon", "Raccoon"),
  animal("bat", "Bat"),
  animal("chicken", "Chicken"),
  animal("hamster", "Hamster"),
  animal("lizard", "Lizard"),
  animal("seahorse", "Seahorse"),
  animal("starfish", "Starfish"),
  animal("toucan", "Toucan"),
] as const;
export type AnimalId = (typeof ANIMALS)[number]["id"];

/**
 * One face on the roster. `named: false` means `name` is a placeholder
 * ("Member", "Guest", "Anonymous Duck", "Agent"). `agent.label` is an owner's
 * private token label and is sent only to that owner.
 */
export const PresenceEntrySchema = z.object({
  key: z.string().regex(PRESENCE_KEY_RE),
  kind: z.enum(["person", "anon", "agent"]),
  name: z.string().max(PRESENCE_NAME_MAX),
  named: z.boolean(),
  color: z
    .number()
    .int()
    .min(0)
    .max(PRESENCE_PALETTE_SIZE - 1),
  animal: z.string().optional(),
  agent: z
    .object({
      owner: z.string().max(PRESENCE_NAME_MAX),
      /** Only a server-verified session can carry an animal or open a profile. */
      linked: z.literal(true).optional(),
      animal: z
        .object({
          id: z.string(),
          color: z
            .number()
            .int()
            .min(0)
            .max(PRESENCE_PALETTE_SIZE - 1),
        })
        .optional(),
      mine: z.literal(true).optional(),
      product: z.string().max(PRESENCE_NAME_MAX).optional(),
      label: z.string().max(PRESENCE_NAME_MAX).optional(),
      state: z.enum(["viewing", "editing"]),
      activity: z.string().max(PRESENCE_ACTIVITY_MAX).optional(),
    })
    .optional(),
});
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;

/** Most recent arrival first; at most PRESENCE_LIST_MAX viewers, `total` counts all. */
export const PresenceFrameSchema = z.object({
  type: z.literal("presence"),
  viewers: z.array(PresenceEntrySchema).max(PRESENCE_LIST_MAX),
  total: z.number().int().min(0),
});
export type PresenceFrame = z.infer<typeof PresenceFrameSchema>;

/** The caller's own key, on `hello`. */
export const PresenceKeySchema = z.string().regex(PRESENCE_KEY_RE);

/**
 * An agent's touch (server-internal RPC argument; never sent to clients).
 * `ownerActor` is `u:{id}`.
 */
export type AgentTouch = {
  /** Request start, before any credential or artifact access read. */
  authzAt: number;
  key: string;
  product: string | null;
  owner: string;
  ownerActor: string;
  /** Server-side only. Never send a raw bus identity to a viewer. */
  verified?: {
    identityId: string;
    kind: string;
    name: string;
    namespace: string;
    machine?: string;
    version?: string;
  };
  label: string | null;
  write: boolean;
  activity: string | null;
};

/** A reference to a face the caller can see. Never accept a bus id or a name. */
export const AgentProfileSourceSchema = z.union([
  z.strictObject({ viewer: PresenceKeySchema }),
  z.strictObject({
    thread: z.string().refine(isId),
    comment: z.string().refine(isId),
    mention: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
      .optional(),
  }),
]);
export type AgentProfileSource = z.infer<typeof AgentProfileSourceSchema>;

export const AgentProfileSchema = z.object({
  name: z.string(),
  owner: z.string(),
  animal: z
    .object({
      id: z.string(),
      color: z
        .number()
        .int()
        .min(0)
        .max(PRESENCE_PALETTE_SIZE - 1),
    })
    .nullable(),
  /** No state when the hub could not be reached. */
  state: z.enum(["live", "away"]).optional(),
  mine: z
    .object({
      machine: z.string().optional(),
      app: z.string().optional(),
      version: z.string().optional(),
      namespace: z.string().optional(),
      role: z.string().optional(),
      startedAt: z.string().optional(),
      connection: z
        .enum(["Queued", "Waiting for your OK", "Starting"])
        .optional(),
      lastActiveAt: z.string().optional(),
      status: z.string().optional(),
    })
    .optional(),
  /** Only the detail page asks for the work lists. */
  work: z
    .array(
      z.object({
        artifactId: z.string(),
        title: z.string(),
        at: z.string(),
        version: z.number().int().positive().optional(),
        thread: z.string().optional(),
        comment: z.string().optional(),
      }),
    )
    .optional(),
  asks: z
    .array(
      z.object({
        artifactId: z.string(),
        question: z.string(),
        thread: z.string(),
        comment: z.string(),
      }),
    )
    .optional(),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;
