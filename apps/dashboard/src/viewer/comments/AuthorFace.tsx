import {
  type AnimalId,
  type AssistantAvatar,
  type CommentAuthor,
  HOSTED_AI_AGENT_KEY,
  PRESENCE_PALETTE_SIZE,
} from "@oa/shared";
import { Bot } from "lucide-react";
import { HostedAiMark } from "../../ai/HostedAiBits";
import { formatModelBadge, isHostedAiAuthor } from "../../api/ai";
import { AppMark, agentLocation, tidyToken } from "../../bus/AgentApp";
import { AnimalIcon } from "../presence/animals";

/** A pass can show the person's handle in place of a name (#3742). */
export function firstInitial(name: string): string {
  return (Array.from(name.replace(/^@/, ""))[0] ?? "?").toUpperCase();
}

/** Up to two initials of a display name, or one for a handle or invited address. */
export function initials(name: string): string {
  const trimmed = name.trim();
  if (trimmed.includes("@")) return firstInitial(trimmed);
  const w = trimmed.split(/\s+/).filter(Boolean);
  const first = (x?: string) => Array.from(x ?? "")[0] ?? "";
  const out =
    w.length > 1
      ? `${first(w[0])}${first(w[w.length - 1])}`
      : Array.from(w[0] ?? "?")
          .slice(0, 2)
          .join("");
  return out.toUpperCase();
}

/** A linked agent needs its animal; without one it reads as unlinked. */
const linkedFace = (a: CommentAuthor) =>
  a.kind === "agent" && a.linked === true && a.animal ? a.animal : null;

// #5047, Dufk4JXUDc94dpo2. Strokes scale with the SVG. The dashed border
// needs more room than a solid tile, so the robot has its own size.
const TILES = {
  16: {
    box: "size-4 rounded-sm",
    glyph: "size-[15px]",
    stroke: 2.4,
    bot: "size-3",
  },
  20: {
    box: "size-5 rounded-md",
    glyph: "size-[19px]",
    stroke: 2.25,
    bot: "size-[15px]",
  },
  24: {
    box: "size-6 rounded-md",
    glyph: "size-6",
    stroke: 2,
    bot: "size-[18px]",
  },
  28: {
    box: "size-7 rounded-md",
    glyph: "size-[26px]",
    stroke: 2,
    bot: "size-[21px]",
  },
  36: {
    box: "size-9 rounded-md",
    glyph: "size-8",
    stroke: 2,
    bot: "size-[27px]",
  },
  38: {
    box: "size-[38px] rounded-lg",
    glyph: "size-[34px]",
    stroke: 2.4,
    bot: "size-6",
  },
  48: {
    box: "size-12 rounded-[10px]",
    glyph: "size-10",
    stroke: 2,
    bot: "size-9",
  },
};

/** A linked agent's animal in a palette square, or the dashed robot. */
export function AgentTile({
  animal,
  size = 24,
}: {
  animal: { id: string; color: number } | null;
  size?: keyof typeof TILES;
}) {
  const { box, glyph, stroke, bot } = TILES[size];
  if (animal) {
    const n = PRESENCE_PALETTE_SIZE;
    const color = `var(--oa-presence-${((animal.color % n) + n) % n})`;
    return (
      <span
        aria-hidden="true"
        data-avatar="agent"
        data-linked="true"
        data-animal={animal.id}
        style={{ backgroundColor: color }}
        className={`flex ${box} shrink-0 items-center justify-center text-white`}
      >
        <AnimalIcon
          id={animal.id as AnimalId}
          className={glyph}
          strokeWidth={stroke}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-avatar="agent"
      data-linked="false"
      className={`flex ${box} shrink-0 items-center justify-center border border-dashed border-muted-foreground bg-transparent text-muted-foreground`}
    >
      <Bot className={bot} strokeWidth={2.2} />
    </span>
  );
}

/**
 * The face of a mentioned or asked agent (#1890), small and inline,
 * the same tile as a comment author's. Nothing for a guest; nothing for a
 * party with no identity fields (a legacy payload renders as it always did)
 * unless `robot` asks for the dashed robot anyway (the trigger, menu items and
 * picker always draw a face, #3942).
 */
export function PartyFace({
  p,
  guest = false,
  medium = false,
  large = false,
  robot = false,
}: {
  p: {
    key?: string;
    hosted?: boolean;
    linked?: boolean;
    animal?: { id: string; color: number };
    avatar?: AssistantAvatar;
  };
  guest?: boolean;
  medium?: boolean;
  large?: boolean;
  /** An unknown link (`linked` undefined) still draws the dashed robot. */
  robot?: boolean;
}) {
  if (guest) return null;
  if (p.hosted === true || p.key === HOSTED_AI_AGENT_KEY) {
    return (
      <HostedAiMark
        size={large ? "xl" : medium ? "sm" : "xs"}
        avatar={p.avatar}
      />
    );
  }
  if (p.linked === undefined && !robot) return null;
  return (
    <AgentTile
      size={large ? 48 : medium ? 20 : 16}
      animal={p.linked && p.animal ? p.animal : null}
    />
  );
}

/** The live/away dot on a 20px face, in the picker rows and the who-is-notified menu (#3942). */
export function PresenceDot({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-presence={on ? "on" : "off"}
      className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-background ${
        on
          ? "bg-[var(--oa-success-fg,#157a3a)]"
          : "bg-background shadow-[inset_0_0_0_1.5px_var(--oa-border)]"
      }`}
    />
  );
}

/** One face for a comment author: person = initials in a circle; linked agent =
 * its animal in a square tile; unlinked agent = a dashed outline robot. */
export function AuthorFace({
  a,
  small = false,
  medium = false,
  large = false,
  hostedAi: _hostedAi = false,
}: {
  a: CommentAuthor;
  small?: boolean;
  /** 20px, for the picker rows and who-is-notified menu (#3942). */
  medium?: boolean;
  large?: boolean;
  /** #5213: kept for caller compatibility; server-verified hosted authors always render HostedAiMark (#5253). */
  hostedAi?: boolean;
}) {
  if (isHostedAiAuthor(a)) {
    return (
      <HostedAiMark
        size={large ? "xl" : small ? "xs" : medium ? "sm" : "md"}
        avatar={a.avatar}
      />
    );
  }
  if (a.kind !== "agent") {
    const invited = a.invited === true;
    const handle = a.handle && `@${a.handle}`;
    return (
      <span
        aria-hidden="true"
        title={handle && a.name !== handle ? `${a.name} ${handle}` : handle}
        data-avatar=""
        data-invited={invited ? "true" : undefined}
        className={`flex ${
          large
            ? "size-12 rounded-full text-[20px]"
            : small
              ? "size-4 rounded-full text-[8px]"
              : medium
                ? "size-5 rounded-full text-[8px]"
                : "size-6 rounded-full text-[length:var(--oa-text-xs)]"
        } shrink-0 items-center justify-center font-medium ${
          invited
            ? "border-[1.5px] border-dashed border-muted-foreground bg-transparent text-muted-foreground"
            : "border border-primary/30 bg-primary/10 text-foreground"
        }`}
      >
        {initials(a.name)}
      </span>
    );
  }
  return (
    <AgentTile
      animal={linkedFace(a)}
      size={large ? 48 : medium ? 20 : small ? 16 : 24}
    />
  );
}

/**
 * The agent's second line: "[mark] Claude Code · for Leo", or "not linked ·
 * for Leo". A linked agent's app shows its mark (agy S6); a kind the server
 * has no product for shows its own token with a tile of its first letter.
 */
export function AuthorSub({
  a,
  askedBy,
  hosted,
  omitProduct = false,
}: {
  a: CommentAuthor;
  askedBy?: string;
  hosted?: boolean;
  /** Omit the product label when a badge right above already displays it (#5246). */
  omitProduct?: boolean;
}) {
  if (a.kind !== "agent") return null;
  const isLinked = linkedFace(a) !== null;
  const app = omitProduct
    ? ""
    : hosted !== undefined && isHostedAiAuthor(a)
      ? formatModelBadge(hosted, a.model)
      : isLinked
        ? a.product || (a.appKind ? tidyToken(a.appKind) : "")
        : "";
  const lead = omitProduct ? "" : isLinked ? app : "not linked";
  const rest = [
    a.for ? `for ${a.for}` : "",
    askedBy ? `asked by ${askedBy}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  // Machine labels are visible to the owner; other viewers get the app.
  const role = a.role;
  let session = "";
  if (role) {
    const origin = agentLocation(role.machine, app);
    session = role.holder
      ? `was on ${origin}, now on ${agentLocation(role.holderMachine, role.holderProduct)}`
      : `on ${origin}`;
  }
  if (!lead && !rest && !session) return null;
  return (
    <span
      data-for=""
      className={`min-w-0 ${role ? "break-words" : "truncate"} text-[length:var(--oa-text-xs)] text-muted-foreground`}
    >
      {session && (
        <span data-role-session="">
          {session}
          {lead || rest ? " · " : ""}
        </span>
      )}
      {isLinked && <span className="sr-only">linked, </span>}
      {app ? (
        <>
          <AppMark
            product={a.product}
            kind={a.appKind}
            name={app}
            className="me-[4px] size-[12px] align-[-2px]"
          />
          <span aria-hidden="true">{app}</span>
        </>
      ) : (
        lead
      )}
      {lead && rest ? " · " : ""}
      {rest}
    </span>
  );
}
