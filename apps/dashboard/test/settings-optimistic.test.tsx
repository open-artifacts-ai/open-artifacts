import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiClientError, api } from "../src/api/client";
import {
  fk,
  useDeleteFolderShare,
  usePutFolderShare,
  useRenameFolder,
} from "../src/api/folders";
import { useConfirmedData } from "../src/api/optimistic";
import {
  qk,
  useDeleteShare,
  useLabelOAuthClient,
  usePatchArtifact,
  usePatchGithubRepo,
  usePutShare,
  useRelinkAgent,
  useSetGithubRepoAccess,
  useUpdateMe,
  useUpdateSettings,
} from "../src/api/queries";
import { makeQueryClient } from "../src/api/queryClient";

vi.mock("../src/layout/toast", () => ({ toast: vi.fn() }));

let client: ReturnType<typeof makeQueryClient>;
beforeEach(() => {
  client = makeQueryClient();
  vi.spyOn(api, "send");
});
afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// Hold the response until after assertions about the optimistic cache.
async function start(mutate: () => Promise<unknown>) {
  let resolve!: (value: unknown) => void;
  let reject!: (e: Error) => void;
  const response = new Promise<unknown>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  vi.mocked(api.send).mockReturnValueOnce(response);
  let done!: Promise<unknown>;
  await act(async () => {
    done = mutate();
  });
  return {
    succeed: async (value?: unknown) =>
      act(async () => {
        resolve(value);
        await done;
      }),
    fail: async (error: Error) =>
      act(async () => {
        reject(error);
        await expect(done).rejects.toBe(error);
      }),
  };
}

const id = "page";
const page = {
  ...fixtures.artifacts[0],
  id,
  title: "Initial",
  visibility: "private",
  comments: false,
  commenters: "everyone",
  capabilities: { db: false, viewer: true, storage: false },
  dataWriters: "editors",
  allowAnonymousWrites: false,
};
const key = qk.artifact(id);
const refused = new ApiClientError("forbidden", "Denied", 403);

it("updates both library shapes and filtered children, then replays later changes over each server answer", async () => {
  const list = ["artifacts", "latest"];
  const infinite = ["artifacts", "mine", "pages"];
  const children = [...fk.children("parent"), "html"];
  const rows = { items: [page, { ...page, id: "other" }], nextCursor: null };
  client.setQueryData(key, page);
  client.setQueryData(list, rows);
  for (const k of [infinite, children])
    client.setQueryData(k, { pages: [rows], pageParams: [undefined] });
  const { result } = renderHook(
    () => [usePatchArtifact(id), usePatchArtifact(id)] as const,
    { wrapper },
  );
  const first = await start(() =>
    result.current[0].mutateAsync({ visibility: "public" }),
  );
  expect(client.getQueryData(key)).toMatchObject({ visibility: "public" });
  const second = await start(() =>
    result.current[1].mutateAsync({
      visibility: "team",
      comments: "signed-in",
      capabilities: { db: true },
      dataWriters: "viewers",
    }),
  );
  const pending = {
    visibility: "team",
    comments: true,
    commenters: "signed-in",
    capabilities: { db: true, viewer: true },
    allowAnonymousWrites: true,
  };
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(client.getQueryData(key)).toMatchObject(pending);
  expect(client.getQueryData(list)).toMatchObject({
    items: [pending, { id: "other", visibility: "private" }],
  });
  for (const k of [infinite, children])
    expect(client.getQueryData(k)).toMatchObject({
      pages: [{ items: [pending, { id: "other" }] }],
    });
  await first.succeed({
    ...page,
    visibility: "public",
    title: "Updated elsewhere",
  });
  expect(client.getQueryData(key)).toMatchObject({
    ...pending,
    title: "Updated elsewhere",
  });
  expect(api.send).toHaveBeenCalledTimes(2);
  await second.fail(refused);
  const saved = { ...page, visibility: "public", title: "Updated elsewhere" };
  expect(client.getQueryData(key)).toEqual(saved);
  expect(client.getQueryData(children)).toMatchObject({
    pages: [{ items: [saved, { id: "other" }] }],
  });
});

it("cancels a stale read and rolls back two failed edits without reviving the first", async () => {
  client.setQueryData(key, page);
  const read = client
    .fetchQuery({
      queryKey: key,
      queryFn: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    })
    .catch(() => null);
  const { result } = renderHook(() => usePatchArtifact(id), { wrapper });
  const a = await start(() =>
    result.current.mutateAsync({ title: "New", slug: "new" }),
  );
  const b = await start(() =>
    result.current.mutateAsync({ comments: "everyone" }),
  );
  expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
  await read;
  await a.fail(
    new ApiClientError("conflict", "Taken", 409, { reason: "slug_taken" }),
  );
  expect(client.getQueryData(key)).toMatchObject({
    title: "Initial",
    comments: true,
  });
  await b.fail(new Error("offline"));
  expect(client.getQueryData(key)).toEqual(page);
});

it("mirrors settings, reconciles untouched fields and preserves a queued profile edit", async () => {
  client.setQueryData(qk.me, fixtures.me);
  const settings = {
    name: "Old",
    defaultVisibility: "private",
    outsideSharing: false,
  };
  client.setQueryData(qk.settings, settings);
  const { result } = renderHook(
    () => ({ settings: useUpdateSettings(), profile: useUpdateMe() }),
    { wrapper },
  );
  const a = await start(() =>
    result.current.settings.mutateAsync({ name: "New", outsideSharing: true }),
  );
  const b = await start(() =>
    result.current.profile.mutateAsync({ displayName: "Sky", handle: "sky" }),
  );
  expect(client.getQueryData(qk.settings)).toMatchObject({
    name: "New",
    outsideSharing: true,
  });
  expect(client.getQueryData(qk.me)).toMatchObject({
    instance: { name: "New", outsideSharing: true },
    user: { name: "Sky", handle: "sky" },
    handle: "sky",
  });
  const saved = {
    name: "Canonical",
    defaultVisibility: "team",
    outsideSharing: true,
  };
  await a.succeed(saved);
  expect(client.getQueryData(qk.settings)).toEqual(saved);
  expect(client.getQueryData(qk.me)).toMatchObject({
    instance: saved,
    displayName: "Sky",
  });
  const check = { available: false, suggestion: "sky-2" };
  await b.fail(new ApiClientError("conflict", "Taken", 409, check));
  expect(client.getQueryData(["handle-availability", "sky"])).toEqual(check);
  expect(client.getQueryData(qk.me)).toMatchObject({
    instance: saved,
    user: fixtures.me.user,
  });
  const c = await start(() =>
    result.current.settings.mutateAsync({ outsideSharing: false }),
  );
  await c.fail(new ApiClientError("bad_request", "No", 400));
  expect(client.getQueryData(qk.settings)).toEqual(saved);
  expect(client.getQueryData(qk.me)).toMatchObject({ instance: saved });
});

it("leaves server-only profile state alone and preserves session failures on rollback", async () => {
  client.setQueryData(qk.me, { ...fixtures.me, needsDisplayName: true });
  const { result } = renderHook(() => useUpdateMe(), { wrapper });
  const edit = await start(() =>
    result.current.mutateAsync({ displayName: "Sam" }),
  );
  expect(client.getQueryData(qk.me)).toMatchObject({
    displayName: "Sam",
    needsDisplayName: true,
  });
  await edit.succeed({
    ...fixtures.me,
    displayName: "Samuel",
    needsDisplayName: false,
  });
  expect(client.getQueryData(qk.me)).toMatchObject({
    displayName: "Samuel",
    needsDisplayName: false,
  });
  const next = await start(() =>
    result.current.mutateAsync({ commentEmail: false }),
  );
  await next.fail(new ApiClientError("unauthorized", "Sign in", 401));
  expect(client.getQueryState(qk.me)?.status).toBe("error");
});

const share = { email: "person@example.com", role: "viewer", createdAt: "now" };
it("serializes role changes and removal, restoring the confirmed role if removal fails", async () => {
  const key = qk.shares(id);
  client.setQueryData(key, [share]);
  const { result } = renderHook(
    () => ({ put: usePutShare(id), del: useDeleteShare(id) }),
    { wrapper },
  );
  const put = await start(() =>
    result.current.put.mutateAsync({ email: share.email, role: "editor" }),
  );
  expect(client.getQueryData(key)).toMatchObject([{ role: "editor" }]);
  const del = await start(() => result.current.del.mutateAsync(share.email));
  expect(client.getQueryData(key)).toEqual([]);
  await put.succeed({ ...share, role: "commenter", emailed: false });
  expect(client.getQueryData(key)).toEqual([]);
  await del.fail(refused);
  expect(client.getQueryData(key)).toMatchObject([{ role: "commenter" }]);
  const invite = await start(() =>
    result.current.put.mutateAsync({ email: "new@example.com" }),
  );
  expect(client.getQueryData(key)).toHaveLength(1);
  await invite.succeed({
    ...share,
    email: "new@example.com",
    name: "New",
    emailed: true,
  });
  expect(client.getQueryData(key)).toMatchObject([
    { role: "commenter" },
    { name: "New" },
  ]);
  const remove = await start(() => result.current.del.mutateAsync(share.email));
  await remove.succeed();
  expect(client.getQueryData(key)).toMatchObject([{ name: "New" }]);
});

it("updates folder names through breadcrumbs, top, child and picker caches, then rolls back a refusal", async () => {
  const folder = { id, name: "Old" };
  client.setQueryData(fk.detail(id), {
    ...folder,
    access: "owner",
    breadcrumb: [folder],
  });
  client.setQueryData(fk.top(), { pages: [{ items: [folder] }] });
  client.setQueryData(fk.children("parent"), {
    pages: [{ folders: [folder], items: [] }],
  });
  client.setQueryData(fk.pickerChildren("parent"), [folder]);
  const { result } = renderHook(() => useRenameFolder(), { wrapper });
  const check = (name: string) => {
    expect(client.getQueryData(fk.detail(id))).toMatchObject({
      name,
      access: "owner",
      breadcrumb: [{ name }],
    });
    expect(client.getQueryData(fk.top())).toMatchObject({
      pages: [{ items: [{ name }] }],
    });
    expect(client.getQueryData(fk.children("parent"))).toMatchObject({
      pages: [{ folders: [{ name }] }],
    });
    expect(client.getQueryData(fk.pickerChildren("parent"))).toMatchObject([
      { name },
    ]);
  };
  const a = await start(() =>
    result.current.mutateAsync({ id, name: "Draft" }),
  );
  check("Draft");
  await a.succeed({ ...folder, name: "Confirmed" });
  check("Confirmed");
  const b = await start(() =>
    result.current.mutateAsync({ id, name: "Retry" }),
  );
  await b.fail(new ApiClientError("internal", "Unavailable", 500));
  check("Confirmed");
});

it("waits for a widening preview and only removes a direct share optimistically", async () => {
  client.setQueryData(fk.shares(id), [share]);
  client.setQueryData(fk.inheritedShares(id), {
    pages: [{ inherited: [share] }],
  });
  const { result } = renderHook(
    () => ({ put: usePutFolderShare(id), del: useDeleteFolderShare(id) }),
    { wrapper },
  );
  const preview = await start(() =>
    result.current.put.mutateAsync({ email: share.email, role: "editor" }),
  );
  expect(client.getQueryData(fk.shares(id))).toEqual([share]);
  await preview.succeed({ preview: true });
  const remove = await start(() => result.current.del.mutateAsync(share.email));
  expect(client.getQueryData(fk.shares(id))).toEqual([]);
  expect(client.getQueryData(fk.inheritedShares(id))).toEqual({
    pages: [{ inherited: [share] }],
  });
  await remove.fail(refused);
  expect(client.getQueryData(fk.shares(id))).toEqual([share]);
});

it("reconciles repo access, OAuth labels and the selected agent without inventing agent identity", async () => {
  const repo = "org/name";
  client.setQueryData(qk.githubRepos, [
    { repo, visibility: "private", allowedUserIds: [] },
  ]);
  client.setQueryData(qk.oauthClients, [{ grantId: "grant", label: "Old" }]);
  client.setQueryData(key, page);
  client.setQueryData(
    ["comment-agents", id],
    [{ key: "agent", name: "Reviewer", owner: null }],
  );
  const { result } = renderHook(
    () => ({
      patch: usePatchGithubRepo(),
      access: useSetGithubRepoAccess(),
      label: useLabelOAuthClient(),
      link: useRelinkAgent(id),
    }),
    { wrapper },
  );
  const a = await start(() =>
    result.current.patch.mutateAsync({ repo, patch: { installationId: 42 } }),
  );
  const b = await start(() =>
    result.current.access.mutateAsync({ repo, userIds: ["u"] }),
  );
  expect(client.getQueryData(qk.githubRepos)).toMatchObject([
    { installationId: 42, allowedUserIds: ["u"] },
  ]);
  await a.succeed({ repo, installationId: 43, allowedUserIds: [] });
  await b.fail(refused);
  expect(client.getQueryData(qk.githubRepos)).toMatchObject([
    { installationId: 43, allowedUserIds: [] },
  ]);
  const c = await start(() =>
    result.current.label.mutateAsync({ grantId: "grant", label: "New" }),
  );
  expect(client.getQueryData(qk.oauthClients)).toMatchObject([
    { label: "New" },
  ]);
  await c.fail(refused);
  expect(client.getQueryData(qk.oauthClients)).toMatchObject([
    { label: "Old" },
  ]);
  const d = await start(() =>
    result.current.link.mutateAsync({ agentKey: "agent" }),
  );
  expect(client.getQueryData(key)).toMatchObject({
    linkedAgent: { key: "agent", name: "Reviewer" },
    pageAgent: { key: "agent", name: "Reviewer" },
  });
  await d.fail(refused);
  expect(client.getQueryData(key)).toEqual(page);
});

it("keeps viewer capabilities on the last server response even when the response matches the optimistic cache", async () => {
  client.setQueryData(key, page);
  const { result } = renderHook(
    () => ({
      patch: usePatchArtifact(id),
      confirmed: useConfirmedData<typeof page>(key),
    }),
    { wrapper },
  );
  const capabilities = { ...page.capabilities, db: true };
  const save = await start(() =>
    result.current.patch.mutateAsync({ capabilities }),
  );
  expect(client.getQueryData(key)).toMatchObject({ capabilities });
  expect(result.current.confirmed?.capabilities.db).toBe(false);
  await save.succeed({ ...page, capabilities });
  expect(result.current.confirmed?.capabilities.db).toBe(true);
  const refusedEdit = await start(() =>
    result.current.patch.mutateAsync({ capabilities: { db: false } }),
  );
  await refusedEdit.fail(
    new ApiClientError("reauth_required", "Reauthenticate", 401),
  );
  expect(result.current.confirmed?.capabilities.db).toBe(true);
});

it("does not dismiss a server break-glass challenge on a late settings response", async () => {
  client.setQueryData(qk.me, fixtures.me);
  const { result } = renderHook(() => useUpdateSettings(), { wrapper });
  const edit = await start(() => result.current.mutateAsync({ name: "New" }));
  const challenge = new ApiClientError("break_glass_required", "Verify", 401);
  client
    .getQueryCache()
    .find({ queryKey: qk.me })
    ?.setState({ status: "error", error: challenge });
  await edit.succeed({ name: "New", defaultVisibility: "private" });
  expect(client.getQueryState(qk.me)).toMatchObject({
    status: "error",
    error: challenge,
  });
});
