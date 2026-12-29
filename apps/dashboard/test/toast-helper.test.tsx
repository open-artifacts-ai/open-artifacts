// findVisibleToast: Sonner commits a toast at opacity 0 and fades it in from
// an effect, so a toast assertion waits for the visible state.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it } from "vitest";
import { Toaster, toast } from "../src/layout/toast";
import { findVisibleToast } from "./harness";

const activeToasts = () =>
  document.querySelectorAll('[data-sonner-toast]:not([data-removed="true"])');

it("resolves to the toast's text once the toast shows", async () => {
  render(<Toaster />);
  act(() => {
    toast({ title: "Saved the thing", tone: "success" });
  });
  const el = await findVisibleToast("Saved the thing");
  expect(el).toBeVisible();
  expect(el.closest("[data-sonner-toast]")).toHaveAttribute(
    "data-mounted",
    "true",
  );
});

it("rejects text that isn't in a toast", async () => {
  render(<p>Plain text</p>);
  await expect(
    findVisibleToast("Plain text", { timeout: 200 }),
  ).rejects.toThrow();
});

it("deduplicates repeated toasts with the same id in place", async () => {
  render(<Toaster />);
  act(() => {
    toast({ id: "dup-toast", title: "First copy", tone: "danger" });
    toast({ id: "dup-toast", title: "Updated copy", tone: "danger" });
    toast({ id: "dup-toast", title: "Updated copy", tone: "danger" });
  });
  await findVisibleToast("Updated copy");
  expect(activeToasts()).toHaveLength(1);
});

it("keeps a single visible toast when an action synchronously re-emits the same id", async () => {
  render(<Toaster />);
  const emit = () =>
    toast({
      id: "sync-retry",
      title: "Couldn’t load pinned pages",
      description: "You’re offline. Reconnect to retry.",
      tone: "danger",
      action: { label: "Retry", onClick: emit },
    });
  act(emit);
  await findVisibleToast("Couldn’t load pinned pages");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await findVisibleToast("Couldn’t load pinned pages");
  expect(activeToasts()).toHaveLength(1);
});

it("keeps a single active toast when an action asynchronously re-emits the same id", async () => {
  render(<Toaster />);
  let failRetry!: () => void;
  const emit = () =>
    toast({
      id: "async-retry",
      title: "Couldn’t load pinned pages",
      description: "Check your connection and try again.",
      tone: "danger",
      action: {
        label: "Retry",
        onClick: () => {
          void new Promise<void>((resolve) => {
            failRetry = resolve;
          }).then(emit);
        },
      },
    });
  act(emit);
  await findVisibleToast("Couldn’t load pinned pages");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {
    failRetry();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(activeToasts()).toHaveLength(1);
  });
  await findVisibleToast("Couldn’t load pinned pages");
  expect(activeToasts()).toHaveLength(1);
});
