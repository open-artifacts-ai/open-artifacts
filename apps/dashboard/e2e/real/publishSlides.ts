/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { R } from "@oa/shared";
import { APP, expect } from "./fixtures";

const root = fileURLToPath(new URL("./fixtures/slides-demo/", import.meta.url));

function deckFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return deckFiles(path);
    return item.name === "README.md" || item.name === "FONT-LICENSE"
      ? []
      : [path];
  });
}

export async function publishSlides(
  member: { pat: string },
  publicDeck = false,
) {
  const uploaded: Record<string, { uploadId: string }> = {};
  let artifactId = "";
  for (const path of deckFiles(root)) {
    const name = relative(root, path).replaceAll("\\", "/");
    const bytes = readFileSync(path);
    const reserved = await fetch(APP + R.uploads, {
      method: "POST",
      headers: {
        authorization: `Bearer ${member.pat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        path: name,
        size: bytes.length,
        ...(artifactId && { artifactId }),
      }),
    });
    expect(reserved.ok, reserved.ok ? "" : await reserved.text()).toBe(true);
    const upload = (await reserved.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    artifactId = upload.artifactId;
    expect(
      (await fetch(upload.url, { method: "PUT", body: bytes })).status,
    ).toBe(204);
    uploaded[name] = { uploadId: upload.uploadId };
  }

  const published = await fetch(APP + R.artifacts, {
    method: "POST",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: artifactId,
      title: "Ideas Into Action",
      format: "slides",
      ...(publicDeck && { visibility: "public" }),
      entry: "public-fixture.html",
      files: uploaded,
      presenterNotes: {
        cover: "Open with the audience question.",
        opportunity: "Pause on the alignment metric.",
        closing: "Long presenter note for ordinary layout regression. ".repeat(
          80,
        ),
      },
    }),
  });
  expect(published.ok, published.ok ? "" : await published.text()).toBe(true);
  const deck = (await published.json()) as { id: string; version: number };

  return deck;
}
