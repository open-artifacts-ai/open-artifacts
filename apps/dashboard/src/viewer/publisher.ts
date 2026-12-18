/**
 * #2610 part 1: who published the version on screen, in OA Product's words.
 * Pure, so the rules (who sees the agent, how the line shortens) are tested
 * apart from the title bar.
 */
import type { UserRef, VersionInfo } from "@oa/shared";
import { shortDate } from "../bus/format";
import { personFirst, personName } from "../layout/person";
import { relativeTime } from "../library/time";

export type Publisher = {
  /** The agent, for a member; null for a person-published page, a guest or a signed-out visitor. */
  agent: VersionInfo["agent"];
  person: UserRef;
  /** The person is the viewer: "your agent". */
  mine: boolean;
  version: number;
  /** The version on screen is the current one. */
  current: boolean;
  createdAt: string;
};

/**
 * A signed-out visitor's name for the person: the real name only, never an
 * email (OA Axe). The server sends the name or null; a name that is an
 * address is treated as null too.
 */
const signedOutName = (u: UserRef) => {
  const name = u.name?.trim();
  return name && !name.includes("@") ? name : null;
};

/**
 * The publisher as the viewer may see it. Guests and signed-out visitors see
 * the person only: never the agent's name or picture, whatever the server sent.
 * A signed-out visitor never gets an email: with no real name there is no
 * publisher to show (null), and the line is hidden.
 */
type VersionWho = {
  agent: VersionInfo["agent"];
  createdBy: UserRef;
  version: number;
  createdAt: string;
};
type Viewer = { outsider: boolean; meId: string | null };
export function publisherFor(
  info: VersionWho,
  viewer: Viewer & { signedOut?: false },
  currentVersion: number,
): Publisher;
export function publisherFor(
  info: VersionWho,
  viewer: Viewer & { signedOut: boolean },
  currentVersion: number,
): Publisher | null;
export function publisherFor(
  info: VersionWho,
  viewer: Viewer & { signedOut?: boolean },
  currentVersion: number,
): Publisher | null {
  let person = info.createdBy;
  if (viewer.signedOut) {
    const name = signedOutName(person);
    if (!name) return null;
    person = { id: person.id, name, email: null };
  }
  return {
    agent: viewer.outsider || viewer.signedOut ? null : info.agent,
    person,
    mine: viewer.meId !== null && viewer.meId === info.createdBy.id,
    version: info.version,
    current: info.version === currentVersion,
    createdAt: info.createdAt,
  };
}

/** "Leo's agent", or "your agent". */
const whoseShort = (p: Publisher) =>
  p.mine ? "your agent" : `${personFirst(p.person)}'s agent`;
/** The sheet's line starts with it: "Leo Urbina's agent", or "Your agent". */
const whoseLong = (p: Publisher) =>
  p.mine ? "Your agent" : `${personName(p.person)}'s agent`;

/** The line's name: the agent, or the person who published. */
export const publisherName = (p: Publisher) =>
  p.agent ? p.agent.name : personName(p.person);

/**
 * The parts beside the title, in the order they drop as the row tightens:
 * the time (or, on an older version, "v9 · last week") first, then "Leo's
 * agent", then the name. Stage 3 is the picture only.
 */
export function lineParts(
  p: Publisher,
  stage: 0 | 1 | 2 | 3,
  now = Date.now(),
): string[] {
  if (stage >= 3) return [];
  // One time form in the line and the sheet: the relative one (Design).
  const ago = relativeTime(p.createdAt, now);
  const when = p.current ? ago : `v${p.version} · ${ago}`;
  const parts = [publisherName(p)];
  if (p.agent && stage < 2) parts.push(whoseShort(p));
  if (stage < 1) parts.push(when);
  return parts;
}

/** The accessible name and tooltip: always the full line. */
export function fullLine(p: Publisher, now = Date.now()): string {
  const when = relativeTime(p.createdAt, now);
  const tail = p.current ? when : `version ${p.version}, ${when}`;
  return p.agent
    ? `Published by ${p.agent.name}, ${whoseShort(p)}, ${tail}`
    : `Published by ${personName(p.person)}, ${tail}`;
}

/** The phone sheet's two lines: "Published by OA Design" and "Leo Urbina's agent · 2 hours ago · version 12". */
export function sheetLines(p: Publisher, now = Date.now()): [string, string] {
  const when = relativeTime(p.createdAt, now);
  const tail = `${when} · version ${p.version}`;
  return p.agent
    ? [`Published by ${p.agent.name}`, `${whoseLong(p)} · ${tail}`]
    : [`Published by ${personName(p.person)}`, tail];
}

export type FirstPublisher = {
  person: UserRef;
  createdAt: string;
};

export type DesktopCard = {
  /** Heading: "{agent}" or "{person}". */
  name: string;
  /** Under the heading for an agent: "{Whose} agent" or "{Whose} agent · {product}". */
  sub: string | null;
  /** "Published version {n} · {relative time}". */
  published: string;
  /** "First published by {person} · {date}". */
  first: string | null;
};

/**
 * The desktop card (screens v4): no access part (that stays on the phone
 * sheet), agent/person header, "Published version {n} · {time}", and
 * "First published by {person} · {date}".
 */
export function cardLines(
  p: Publisher,
  first: FirstPublisher | null,
  now = Date.now(),
): DesktopCard {
  const product =
    p.agent?.product && p.agent.product !== p.agent.name
      ? p.agent.product
      : null;
  const sub = p.agent
    ? p.agent.masked
      ? product
      : product
        ? `${whoseLong(p)} · ${product}`
        : whoseLong(p)
    : null;
  return {
    name: publisherName(p),
    sub,
    published: `Published version ${p.version} · ${relativeTime(p.createdAt, now)}`,
    first: first
      ? `First published by ${personName(first.person)} · ${shortDate(first.createdAt, now)}`
      : null,
  };
}
