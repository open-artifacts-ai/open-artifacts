import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  uploadFiles: vi.fn(),
  createArtifact: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("../src/upload/uploadPipeline", async (orig) => ({
  ...(await orig<typeof import("../src/upload/uploadPipeline")>()),
  uploadFiles: m.uploadFiles,
  createArtifact: m.createArtifact,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => m.navigate }));
vi.mock("../src/auth/permissions", () => ({
  useHosted: () => ({ features: [], personalSpaceId: undefined }),
}));

import { UploadDialog } from "../src/upload/UploadDialog";

const file = (name: string) =>
  new File(["<p>x</p>"], name, { type: "text/html" });

const open = (files: File[]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UploadDialog files={files} onClose={vi.fn()} />
    </QueryClientProvider>,
  );

const create = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
};

const bar = () => document.querySelector("[data-up-bar]") as HTMLElement;

beforeEach(() => {
  m.uploadFiles.mockReset();
  m.createArtifact.mockReset();
  m.navigate.mockReset();
});
afterEach(() => cleanup());

describe("UploadDialog progress wiring (#4442)", () => {
  it("one file: names the file while the PUT is held", async () => {
    m.uploadFiles.mockImplementation(
      (
        _i: unknown,
        onProgress: (p: { done: number; total: number }) => void,
      ) => {
        onProgress({ done: 0, total: 1 });
        return new Promise(() => {});
      },
    );
    open([file("quarterly-report.html")]);
    await create();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Uploading quarterly-report.html…",
    );
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
    expect(screen.queryByText(/Uploaded/)).toBeNull();
  });

  it("three files: counts from 1 and shows the current file, then advances", async () => {
    let report: (p: { done: number; total: number }) => void = () => {};
    m.uploadFiles.mockImplementation(
      (
        _i: unknown,
        onProgress: (p: { done: number; total: number }) => void,
      ) => {
        report = onProgress;
        onProgress({ done: 0, total: 3 });
        return new Promise(() => {});
      },
    );
    open([file("index.html"), file("page-2.html"), file("page-3.html")]);
    await create();
    expect(screen.getByText("Uploading 1 of 3…")).toBeInTheDocument();
    expect(document.querySelector("[data-up-progress-file]")).toHaveTextContent(
      "index.html",
    );
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
    act(() => report({ done: 1, total: 3 }));
    expect(screen.getByText("Uploading 2 of 3…")).toBeInTheDocument();
    expect(document.querySelector("[data-up-progress-file]")).toHaveTextContent(
      "page-2.html",
    );
    expect(bar()).toHaveAttribute("data-up-bar", "determinate");
  });

  it("during the create call after the last PUT, says Creating page… with an indeterminate bar", async () => {
    m.uploadFiles.mockResolvedValue({
      reserved: "a1",
      files: { "a.html": { uploadId: "u1" } },
    });
    m.createArtifact.mockReturnValue(new Promise(() => {}));
    open([file("a.html")]);
    await create();
    expect(screen.getByRole("status")).toHaveTextContent("Creating page…");
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
  });

  it("three files: after the last PUT the copy is Creating page…, not 3 of 3", async () => {
    m.uploadFiles.mockResolvedValue({
      reserved: "a1",
      files: {},
    });
    m.createArtifact.mockReturnValue(new Promise(() => {}));
    open([file("index.html"), file("b.html"), file("c.html")]);
    await create();
    expect(screen.getByRole("status")).toHaveTextContent("Creating page…");
    expect(screen.queryByText(/3 of 3/)).toBeNull();
    expect(document.querySelector("[data-up-progress-file]")).toBeNull();
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
  });
});
