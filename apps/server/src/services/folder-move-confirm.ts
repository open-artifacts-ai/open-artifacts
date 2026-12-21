import {
  type AccessChangePreview,
  type ArtifactSummary,
  ASK_QUESTION_MAX,
  COMMENT_BODY_MAX,
  type Folder,
  type Member,
  type MoveArtifactFolderToolInput,
  type MoveArtifactsFolderToolInput,
  type MoveFolderToolInput,
  newId,
  type ShareRole,
  viewerPath,
} from "@oa/shared";
import { verifyMoveHost } from "../ai/move-access.js";
import { authorize, withAccessCache } from "../auth/authz.js";
import {
  askRef,
  MOVE_CANCEL as CANCEL_OPTION_ID,
  MOVE_CONFIRM as CONFIRM_PREFIX,
  readEffect,
} from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  type AccessChangePersonGain,
  type AccessChangePersonLoss,
  type AccessChangePersonRoleShift,
  cancelFolderMoveConfirm,
  decodeFolderPathLabel,
  discardConfirmTokenEffect,
  type FolderMoveConfirmRow,
  findFolderMoveConfirmByCard,
  type MoveCardAction,
  type MovePreviewSnapshot,
  moveArtifactFolder,
  moveFolder,
  previewBulkFolderMove,
  type RequestCaller,
  type ResolvedAccessChanges,
  recordFolderMoveConfirm,
  resolveConfirmTokenPeople,
  verifyMovePreviewFresh,
} from "../page-reads/index.js";
import type { AgentAttr } from "./agent-usage.js";
import { addThread, type CommentWho, withdrawAsk } from "./comments.js";
import { toFolder } from "./folder-access.js";

const REDACTED_MOVE_CARD_BODY =
  "Folder move confirmation requested. Access preview and destination details are visible only to the requesting user.";
const REDACTED_MOVE_CARD_QUESTION = "Confirm this folder move?";

const ROLE_RANK: Record<ShareRole, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
};

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

const formatPerson = (p: { email: string; name: string | null }): string =>
  p.name ? `${p.name} (${p.email})` : p.email;

const scopeSuffix = (
  kind: "artifact" | "folder",
  pages: number,
  folders: number,
): string => {
  if (kind === "artifact") return "";
  const parts: string[] = [];
  if (pages > 0) parts.push(plural(pages, "page"));
  if (folders > 0) parts.push(plural(folders, "folder"));
  return parts.length ? ` (${parts.join(", ")})` : "";
};

/**
 * Formats a bulleted list of access-change lines within a strict character
 * budget, appending `- ...and N more` when truncated.
 */
function formatSectionLines(
  heading: string,
  lines: readonly string[],
  budget: number,
): string {
  if (lines.length === 0 || budget <= heading.length + 2) return "";
  const out = [heading];
  let used = heading.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const remaining = lines.length - i - 1;
    const reserve = remaining > 0 ? `\n- ...and ${remaining} more`.length : 0;
    if (used + 1 + line.length + reserve > budget) {
      const hidden = lines.length - i;
      const more = `- ...and ${hidden} more`;
      if (used + 1 + more.length <= budget) out.push(more);
      break;
    }
    out.push(line);
    used += 1 + line.length;
  }
  return out.join("\n");
}

/**
 * Builds the Ask card body summarizing the move and naming who newly gains,
 * shifts, or loses access, guaranteed `<= COMMENT_BODY_MAX`.
 */
export function formatMovePreviewBody(args: {
  kind: "artifact" | "folder";
  itemLabel: string;
  fromLabel: string;
  toLabel: string;
  preview: AccessChangePreview;
  accessChanges: ResolvedAccessChanges;
}): string {
  const { kind, itemLabel, fromLabel, toLabel, preview, accessChanges } = args;
  const noun = kind === "artifact" ? "page" : "folder";
  const header = `Move ${noun} "${clip(itemLabel, 140)}" from ${clip(fromLabel, 160)} to ${clip(toLabel, 160)}.`;

  // #4201: reserve budget for commentReadChanges up front so long access-change
  // previews never truncate or drop comment-read widening/loss notices.
  const commentReadBlocks: string[] = [];
  if (preview.commentReadChanges) {
    const { gained, lost } = preview.commentReadChanges;
    if (gained.people > 0) {
      commentReadBlocks.push(
        `${gained.people} ${gained.people === 1 ? "person" : "people"} will gain comment read access on ${plural(gained.pages, "page")}.`,
      );
    }
    if (lost.people > 0) {
      commentReadBlocks.push(
        `${lost.people} ${lost.people === 1 ? "person" : "people"} will lose comment read access on ${plural(lost.pages, "page")}.`,
      );
    }
  }
  const commentReadReserve = commentReadBlocks.reduce(
    (sum, note) => sum + 2 + note.length,
    0,
  );

  const blocks: string[] = [header];
  let remaining = COMMENT_BODY_MAX - header.length - commentReadReserve;

  const extraSections =
    (accessChanges.roleChanges.length > 0 ? 1 : 0) +
    (accessChanges.lost.length > 0 ? 1 : 0);

  if (accessChanges.gained.length === 0) {
    const none = "No new people will gain access.";
    blocks.push(none);
    remaining -= 2 + none.length;
  } else {
    const gainBudget =
      extraSections === 0
        ? remaining - 2
        : Math.min(
            remaining - 2,
            Math.max(300, Math.floor((remaining - 2) * 0.65)),
          );
    const gainLines = accessChanges.gained.map(
      (g: AccessChangePersonGain) =>
        `- ${clip(formatPerson(g), 140)} — ${g.role}${scopeSuffix(kind, g.pages, g.folders)}`,
    );
    const sec = formatSectionLines(
      `New people gaining access (${accessChanges.gained.length}):`,
      gainLines,
      gainBudget,
    );
    if (sec) {
      blocks.push(sec);
      remaining -= 2 + sec.length;
    }
  }

  if (accessChanges.roleChanges.length > 0 && remaining > 80) {
    const shiftBudget =
      accessChanges.lost.length > 0
        ? Math.min(
            remaining - 2,
            Math.max(160, Math.floor((remaining - 2) * 0.55)),
          )
        : remaining - 2;
    const shiftLines = accessChanges.roleChanges.map(
      (s: AccessChangePersonRoleShift) =>
        `- ${clip(formatPerson(s), 140)} — ${s.from} -> ${s.to}${scopeSuffix(kind, s.pages, s.folders)}`,
    );
    const sec = formatSectionLines(
      `Access level changes (${accessChanges.roleChanges.length}):`,
      shiftLines,
      shiftBudget,
    );
    if (sec) {
      blocks.push(sec);
      remaining -= 2 + sec.length;
    }
  }

  if (accessChanges.lost.length > 0 && remaining > 80) {
    const lossLines = accessChanges.lost.map(
      (l: AccessChangePersonLoss) =>
        `- ${clip(formatPerson(l), 140)}${scopeSuffix(kind, l.pages, l.folders)}`,
    );
    const sec = formatSectionLines(
      `People losing access (${accessChanges.lost.length}):`,
      lossLines,
      remaining - 2,
    );
    if (sec) {
      blocks.push(sec);
      remaining -= 2 + sec.length;
    }
  }

  for (const note of commentReadBlocks) {
    blocks.push(note);
  }

  if (
    (preview.trashedOpens.pages > 0 || preview.trashedOpens.folders > 0) &&
    remaining > 60
  ) {
    const parts: string[] = [];
    if (preview.trashedOpens.pages > 0)
      parts.push(plural(preview.trashedOpens.pages, "trashed page"));
    if (preview.trashedOpens.folders > 0)
      parts.push(plural(preview.trashedOpens.folders, "trashed folder"));
    const note = `Also widens access if restored from trash: ${parts.join(", ")} (${plural(preview.trashedOpens.people, "person")}).`;
    if (note.length + 2 <= remaining) blocks.push(note);
  }

  const body = blocks.join("\n\n");
  return body.length <= COMMENT_BODY_MAX ? body : clip(body, COMMENT_BODY_MAX);
}

const stripToken = (preview: AccessChangePreview) => ({
  gains: preview.gains,
  losses: preview.losses,
  roleChanges: preview.roleChanges,
  trashedOpens: preview.trashedOpens,
  publicLinksLost: preview.publicLinksLost,
  ...(preview.commentReadChanges
    ? { commentReadChanges: preview.commentReadChanges }
    : {}),
  ...(preview.guestReactivated ? { guestReactivated: true } : {}),
});

const widensAccess = (
  preview: AccessChangePreview,
  changes: ResolvedAccessChanges,
): boolean =>
  changes.gained.length > 0 ||
  changes.roleChanges.some((c) => ROLE_RANK[c.to] > ROLE_RANK[c.from]) ||
  (preview.commentReadChanges?.gained.people ?? 0) > 0 ||
  preview.trashedOpens.pages > 0 ||
  preview.trashedOpens.folders > 0;

export type MoveConfirmCardRef = {
  artifactId: string;
  threadId: string;
  commentId: string;
  url: string;
};

export type MovePreviewResult = {
  requiresConfirmation: true;
  alreadyInFolder: false;
  expiresAt: string | null;
  item: {
    kind: "artifact" | "folder";
    id: string;
    label: string;
    from: string;
    to: string;
  };
  preview: ReturnType<typeof stripToken>;
  accessChanges: ResolvedAccessChanges;
  card: MoveConfirmCardRef | null;
};

export type MoveArtifactNoOpResult = {
  requiresConfirmation: false;
  alreadyInFolder: true;
  moved: false;
  artifact: ArtifactSummary;
};

export type MoveFolderNoOpResult = {
  requiresConfirmation: false;
  alreadyInFolder: true;
  moved: false;
  folder: Folder;
};

type AssistantMove = { epoch: number; committed(): void };
type MoveCardArgs = {
  review?: AssistantMove;
  env: Env;
  user: Member;
  agent: AgentAttr | null;
  caller: RequestCaller;
  askArtifactId: string;
  explicitAskArtifact: boolean;
  itemSpaceId: string;
  preview: AccessChangePreview;
  confirmToken: string;
};

async function attachConfirmCard(
  args: MoveCardArgs & {
    action: "artifact.move_folder" | "folder.move";
    itemId: string;
    destinationId: string | null;
    itemLabel: string;
    fromLabel: string;
    toLabel: string;
    accessChanges: ResolvedAccessChanges;
  },
): Promise<MoveConfirmCardRef> {
  const {
    action,
    itemId,
    destinationId,
    itemLabel,
    fromLabel,
    toLabel,
    preview,
    accessChanges,
  } = args;
  const kind = action === "artifact.move_folder" ? "artifact" : "folder";
  const previewBody = formatMovePreviewBody({
    kind,
    itemLabel,
    fromLabel,
    toLabel,
    preview,
    accessChanges,
  });

  const widens = widensAccess(preview, accessChanges);
  const previewQuestion = clip(
    `Confirm moving ${kind === "artifact" ? "page" : "folder"} "${itemLabel}" to ${toLabel}?`,
    ASK_QUESTION_MAX,
  );
  return postMoveCard({
    ...args,
    previewBody,
    previewQuestion,
    widens,
    move: { action, itemId, destinationId },
  });
}

async function postMoveCard(
  args: MoveCardArgs & {
    previewBody: string;
    previewQuestion: string;
    widens: boolean;
    move: MoveCardAction;
  },
): Promise<MoveConfirmCardRef> {
  const {
    env,
    user,
    agent,
    caller,
    askArtifactId,
    explicitAskArtifact,
    itemSpaceId,
    preview,
    confirmToken,
    previewBody,
    previewQuestion,
    widens,
  } = args;
  if (agent?.hosted && !args.review)
    throw new ApiError("not_found", "Not found");
  if (args.review)
    await verifyMoveHost(
      env,
      user.id,
      askArtifactId,
      args.review.epoch,
      args.move.action === "artifact.bulk_move_folder",
    );
  const confirmId = newId();
  const { artifact: askArtifact } = await authorize(
    env,
    caller,
    askArtifactId,
    "comments.moderate",
  );
  if (askArtifact.spaceId !== itemSpaceId) {
    throw new ApiError(
      "bad_request",
      "The confirmation card artifact must be in the same space as the item being moved.",
      { path: "askArtifactId", reason: "folder_space_mismatch" },
    );
  }
  if (askArtifact.comments !== 1) {
    throw new ApiError(
      "comments_off",
      explicitAskArtifact
        ? "Comments are off on the confirmation card artifact. Enable comments or pick another comment-enabled artifact."
        : "Comments are off on this artifact. Enable comments or pass askArtifactId for a comment-enabled artifact to create a move confirmation card.",
    );
  }

  const who: CommentWho = { kind: "user", id: user.id, agent };
  const viewer = { userId: user.id, short: null, agent, caller };

  let card: { threadId: string; commentId: string } | undefined;
  try {
    // Store only a redacted, non-PII placeholder in the shared comment thread
    // (DO, inbox, emails, ask index). The full recipient names, emails, roles
    // and folder paths are persisted in `ask_effects` and hydrated on
    // read strictly for `actorId`.
    const thread = await addThread(
      env,
      askArtifact,
      who,
      viewer,
      {
        body: REDACTED_MOVE_CARD_BODY,
        anchor: { kind: "note" },
        notifyPageAgent: false,
        ask: {
          question: REDACTED_MOVE_CARD_QUESTION,
          options: [
            {
              id: CONFIRM_PREFIX + confirmId,
              label: "Confirm move",
              ...(widens ? { action: "share" as const } : {}),
            },
            { id: CANCEL_OPTION_ID, label: "Cancel move" },
          ],
          to: [{ key: user.id }],
        },
      },
      {
        irreversible: true,
        moderator: true,
        after: { version: askArtifact.currentVersion },
      },
    );
    const first = thread.comments[0];
    if (!first?.ask) throw new Error("Missing folder move confirmation card");
    card = { threadId: thread.id, commentId: first.id };

    const now = Date.now();
    const expiresAt = preview.expiresAt
      ? Date.parse(preview.expiresAt)
      : now + 10 * 60_000;
    await recordFolderMoveConfirm(env, {
      id: confirmId,
      commentId: card.commentId,
      askArtifactId,
      threadId: card.threadId,
      actorId: user.id,
      ...args.move,
      assistantEpoch: args.review?.epoch,
      confirmToken,
      previewBody,
      previewQuestion,
      createdAt: now,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : now + 10 * 60_000,
    });

    args.review?.committed();
    return {
      artifactId: askArtifactId,
      threadId: card.threadId,
      commentId: card.commentId,
      url: `${appOrigin(env)}${viewerPath(askArtifactId)}`,
    };
  } catch (error) {
    if (card) {
      try {
        const bound = await readEffect(
          env,
          askRef(askArtifactId, card.threadId, card.commentId),
        );
        if (bound?.id !== confirmId) {
          await withdrawAsk(
            env,
            askArtifactId,
            card.threadId,
            card.commentId,
            who,
            viewer,
          );
        }
      } catch (cleanupError) {
        logWarn("folder_move_ask_retirement_failed", cleanupError, {
          askArtifactId,
        });
      }
    }
    throw error;
  }
}

const snapshotLocationLabel = (
  folderId: string | null,
  pathFingerprint: string,
  rootLabel: string | null,
): string => {
  if (folderId === null) {
    if (!rootLabel)
      throw new Error("Missing top-level space label in move preview snapshot");
    return rootLabel;
  }
  return decodeFolderPathLabel(pathFingerprint, folderId);
};

/**
 * MCP `move_artifact_folder`: runs Step 1 of `moveArtifactFolder` (computing
 * the real SQL access-change preview + signed confirmToken), resolves who
 * newly gains/shifts/loses access, and posts a bound Ask confirmation card.
 */
export async function requestArtifactFolderMove(
  env: Env,
  user: Member,
  input: MoveArtifactFolderToolInput,
  agent: AgentAttr | null,
  caller: RequestCaller,
  ctx?: Ctx,
  review?: AssistantMove,
): Promise<MovePreviewResult | MoveArtifactNoOpResult> {
  let snapshot: MovePreviewSnapshot | undefined;
  const step1 = await moveArtifactFolder(
    env,
    user,
    input.id,
    { folderId: input.folderId },
    {
      assistantPreview: !!agent?.hosted || !!review,
      interactive: false,
      onSnapshot: (s) => {
        snapshot = s;
      },
    },
    ctx,
  );
  if (!("preview" in step1)) {
    return {
      requiresConfirmation: false,
      alreadyInFolder: true,
      moved: false,
      artifact: step1,
    };
  }
  const confirmToken = step1.confirmToken;
  if (!confirmToken) throw new Error("Missing confirm token on move preview");
  if (!snapshot) throw new Error("Missing move preview snapshot");

  try {
    const accessChanges = await resolveConfirmTokenPeople(env, confirmToken);
    const fromLabel = snapshotLocationLabel(
      snapshot.sourceId,
      snapshot.sourcePath,
      snapshot.rootLabel,
    );
    const toLabel = snapshotLocationLabel(
      snapshot.destId,
      snapshot.destPath,
      snapshot.rootLabel,
    );
    const askArtifactId = input.askArtifactId ?? input.id;
    const card = await attachConfirmCard({
      review,
      env,
      user,
      agent,
      caller,
      askArtifactId,
      explicitAskArtifact: input.askArtifactId !== undefined,
      itemSpaceId: snapshot.spaceId,
      action: "artifact.move_folder",
      itemId: input.id,
      destinationId: input.folderId,
      itemLabel: snapshot.itemLabel,
      fromLabel,
      toLabel,
      preview: step1,
      accessChanges,
      confirmToken,
    });
    return {
      requiresConfirmation: true,
      alreadyInFolder: false,
      expiresAt: step1.expiresAt,
      item: {
        kind: "artifact",
        id: input.id,
        label: snapshot.itemLabel,
        from: fromLabel,
        to: toLabel,
      },
      preview: stripToken(step1),
      accessChanges,
      card,
    };
  } catch (err) {
    await discardConfirmTokenEffect(env, confirmToken).catch(() => {});
    throw err;
  }
}

/**
 * MCP `move_folder`: runs Step 1 of `moveFolder` (enforcing cycle/depth/sealed/
 * space/size bounds + computing the real SQL access-change preview), resolves
 * who newly gains/shifts/loses access, and when `askArtifactId` is supplied,
 * posts a bound Ask confirmation card so confirming executes Step 2.
 */
export async function requestFolderMove(
  env: Env,
  user: Member,
  input: MoveFolderToolInput,
  agent: AgentAttr | null,
  caller: RequestCaller,
  ctx?: Ctx,
  review?: AssistantMove,
): Promise<MovePreviewResult | MoveFolderNoOpResult> {
  let snapshot: MovePreviewSnapshot | undefined;
  const step1 = await moveFolder(
    env,
    user,
    input.id,
    { parentId: input.parentId },
    {
      interactive: false,
      onSnapshot: (s) => {
        snapshot = s;
      },
    },
    ctx,
  );
  if (!("preview" in step1)) {
    return {
      requiresConfirmation: false,
      alreadyInFolder: true,
      moved: false,
      folder: toFolder(step1),
    };
  }
  const confirmToken = step1.confirmToken;
  if (!confirmToken) throw new Error("Missing confirm token on move preview");
  if (!snapshot) throw new Error("Missing move preview snapshot");

  try {
    const accessChanges = await resolveConfirmTokenPeople(env, confirmToken);
    const fromLabel = snapshotLocationLabel(
      snapshot.sourceId,
      snapshot.sourcePath,
      snapshot.rootLabel,
    );
    const toLabel = snapshotLocationLabel(
      snapshot.destId,
      snapshot.destPath,
      snapshot.rootLabel,
    );

    if (!input.askArtifactId) {
      await discardConfirmTokenEffect(env, confirmToken).catch(() => {});
      return {
        requiresConfirmation: true,
        alreadyInFolder: false,
        expiresAt: step1.expiresAt,
        item: {
          kind: "folder",
          id: input.id,
          label: snapshot.itemLabel,
          from: fromLabel,
          to: toLabel,
        },
        preview: stripToken(step1),
        accessChanges,
        card: null,
      };
    }

    const card = await attachConfirmCard({
      review,
      env,
      user,
      agent,
      caller,
      askArtifactId: input.askArtifactId,
      explicitAskArtifact: true,
      itemSpaceId: snapshot.spaceId,
      action: "folder.move",
      itemId: input.id,
      destinationId: input.parentId,
      itemLabel: snapshot.itemLabel,
      fromLabel,
      toLabel,
      preview: step1,
      accessChanges,
      confirmToken,
    });
    return {
      requiresConfirmation: true,
      alreadyInFolder: false,
      expiresAt: step1.expiresAt,
      item: {
        kind: "folder",
        id: input.id,
        label: snapshot.itemLabel,
        from: fromLabel,
        to: toLabel,
      },
      preview: stripToken(step1),
      accessChanges,
      card,
    };
  } catch (err) {
    await discardConfirmTokenEffect(env, confirmToken).catch(() => {});
    throw err;
  }
}

export type FolderMoveCommitResult =
  | { cancelled: true }
  | { kind: "artifact"; artifact: ArtifactSummary }
  | { kind: "folder"; folder: Folder }
  | { kind: "artifact" | "folder"; alreadyCompleted: true };

/** Called only under the registry's answer reservation. The D1 batch can
 * have succeeded even if the worker lost the reply before saving a receipt. */
export async function executeFolderMove(
  env: Env,
  user: Member,
  row: FolderMoveConfirmRow,
  cancel: boolean,
  ctx?: Ctx,
): Promise<FolderMoveCommitResult> {
  if (cancel) {
    if (
      row.status !== "cancelled" &&
      !(await cancelFolderMoveConfirm(env, row.id, row.confirmToken))
    )
      throw new ApiError(
        "conflict",
        "This move confirmation is no longer pending.",
      );
    return { cancelled: true };
  }
  if (row.status === "confirmed") {
    return {
      kind: row.action === "artifact.move_folder" ? "artifact" : "folder",
      alreadyCompleted: true,
    };
  }
  const now = Date.now();
  // Preflight staleness & authority check BEFORE answerAsk mutates the Ask
  // card, so a stale preview returns 409 preview_stale without falsely
  // marking the card as confirmed. Step 2 still enforces the atomic in-batch
  // EXCEPT check and requireInteractiveCommit on commit.
  await verifyMovePreviewFresh(
    env,
    user,
    row.action,
    row.itemId,
    row.destinationId,
    row.confirmToken,
    now,
  );

  try {
    if (row.action === "artifact.move_folder") {
      const moved = await withAccessCache(() =>
        moveArtifactFolder(
          env,
          user,
          row.itemId,
          { folderId: row.destinationId, confirmToken: row.confirmToken },
          { interactive: true, confirmBindingId: row.id },
          ctx,
        ),
      );
      if ("preview" in moved) {
        throw new ApiError(
          "preview_stale",
          "Access changed since the preview. Review the updated preview and try again.",
        );
      }
      return { kind: "artifact", artifact: moved };
    }
    const moved = await withAccessCache(() =>
      moveFolder(
        env,
        user,
        row.itemId,
        { parentId: row.destinationId, confirmToken: row.confirmToken },
        { interactive: true, confirmBindingId: row.id },
        ctx,
      ),
    );
    if ("preview" in moved) {
      throw new ApiError(
        "preview_stale",
        "Access changed since the preview. Review the updated preview and try again.",
      );
    }
    return { kind: "folder", folder: toFolder(moved) };
  } catch (err) {
    if (err instanceof ApiError && err.code === "preview_stale") {
      const latest = await findFolderMoveConfirmByCard(
        env,
        row.askArtifactId,
        row.threadId,
        row.commentId,
        row.id,
      );
      if (latest && latest.status !== "pending") {
        throw new ApiError(
          "conflict",
          latest.status === "confirmed"
            ? "This move has already been completed."
            : "This move confirmation is no longer pending.",
        );
      }
    }
    throw err;
  }
}

function bulkAccessSummary(p: AccessChangePreview) {
  const lines: string[] = [];
  const describe = (
    count: { people: number; pages: number },
    action: string,
  ) => {
    if (count.people)
      lines.push(
        `${count.people} ${count.people === 1 ? "person" : "people"} will ${action} on ${plural(count.pages, "page")}.`,
      );
  };
  for (const g of p.gains) describe(g, `gain ${g.role} access`);
  describe(p.losses, "lose access");
  for (const change of p.roleChanges)
    describe(change, `change from ${change.from} to ${change.to}`);
  if (p.commentReadChanges) {
    describe(p.commentReadChanges.gained, "gain comment read access");
    describe(p.commentReadChanges.lost, "lose comment read access");
  }
  return lines.join("\n") || "No access changes.";
}

export async function requestBulkFolderMove(
  env: Env,
  user: Member,
  input: MoveArtifactsFolderToolInput,
  agent: AgentAttr | null,
  caller: RequestCaller,
  review?: AssistantMove,
) {
  const { snapshot, preview, rootLabel, host, titles } =
    await previewBulkFolderMove(env, user, input);
  const confirmToken = preview.confirmToken;
  if (!confirmToken) throw new Error("Missing bulk move preview token");
  try {
    const askArtifactId = input.askArtifactId ?? host;
    if (!askArtifactId)
      throw new ApiError(
        "comments_off",
        "Pass askArtifactId for a page with comments enabled in this space.",
      );
    const to = snapshotLocationLabel(
      snapshot.folderId,
      snapshot.destPath,
      rootLabel,
    );
    const count = snapshot.ids.length;
    const remaining = count - titles.length;
    const previewQuestion = clip(
      `Move ${plural(count, "page")} to ${to}?`,
      ASK_QUESTION_MAX,
    );
    const sample =
      titles.map((t) => `- ${clip(t, 120)}`).join("\n") +
      (remaining ? `\n+ ${remaining} more` : "");
    const summary = bulkAccessSummary(preview);
    // Even a twenty-level folder path must leave room for every access change.
    const header = clip(
      `Move ${plural(count, "page")} to ${to}.`,
      COMMENT_BODY_MAX - sample.length - summary.length - 4,
    );
    const previewBody = [header, sample, summary].join("\n\n");
    const widens =
      preview.gains.length > 0 ||
      preview.roleChanges.some((c) => ROLE_RANK[c.to] > ROLE_RANK[c.from]) ||
      !!preview.commentReadChanges?.gained.people;
    const card = await postMoveCard({
      review,
      env,
      user,
      agent,
      caller,
      askArtifactId,
      explicitAskArtifact: input.askArtifactId !== undefined,
      itemSpaceId: snapshot.spaceId,
      preview,
      confirmToken,
      previewBody,
      previewQuestion,
      widens,
      move: { action: "artifact.bulk_move_folder", snapshot },
    });
    return {
      requiresConfirmation: true,
      count,
      expiresAt: preview.expiresAt,
      card: { ...card, url: `${card.url}?thread=${card.threadId}` },
    };
  } catch (error) {
    await discardConfirmTokenEffect(env, confirmToken).catch(() => {});
    throw error;
  }
}
