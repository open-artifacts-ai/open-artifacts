import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { UploadProgress } from "../src/upload/UploadDialog";

const bar = () => document.querySelector("[data-up-bar]") as HTMLElement;

describe("UploadDialog active progress (#4442)", () => {
  it("single file: Uploading <filename>… with an indeterminate bar", () => {
    render(
      <UploadProgress progress={{ done: 0, total: 1 }} name="report.html" />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Uploading report.html…",
    );
    expect(screen.queryByText(/Uploaded/)).toBeNull();
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
  });

  it("multi file at done 0: Uploading 1 of N… with the filename below, indeterminate", () => {
    render(
      <UploadProgress progress={{ done: 0, total: 3 }} name="site/a.css" />,
    );
    expect(screen.getByText("Uploading 1 of 3…")).toBeInTheDocument();
    expect(document.querySelector("[data-up-progress-file]")).toHaveTextContent(
      "a.css",
    );
    expect(screen.queryByText(/Uploaded/)).toBeNull();
    expect(bar()).toHaveAttribute("data-up-bar", "indeterminate");
  });

  it("multi file mid-way: determinate fill and the next index, capped at total", () => {
    const { rerender } = render(
      <UploadProgress progress={{ done: 1, total: 4 }} name="b.js" />,
    );
    expect(screen.getByText("Uploading 2 of 4…")).toBeInTheDocument();
    expect(bar()).toHaveAttribute("data-up-bar", "determinate");
    expect(bar().querySelector<HTMLElement>(".up-bar-fill")?.style.width).toBe(
      "25%",
    );
    rerender(<UploadProgress progress={{ done: 4, total: 4 }} name="d.js" />);
    expect(screen.getByText("Uploading 4 of 4…")).toBeInTheDocument();
    expect(bar().querySelector<HTMLElement>(".up-bar-fill")?.style.width).toBe(
      "100%",
    );
  });
});
