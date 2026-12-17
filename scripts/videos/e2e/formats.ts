import { R } from "@oa/shared";
import { expect, type Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { pack, publish, read } from "./checklist.ts";
import { palette, picnic } from "./picnic.ts";
import { call, type Scene, setup } from "./workspace.ts";

async function documentEdit({ agent, page, take }: Scene, editor: Page) {
  const { id } = await call(agent, "publish_artifact", {
    title: "Picnic brief",
    format: "doc",
    content:
      "# Saturday picnic\n\nSix places at the table. Everyone brings a cup.\n\n## Meet up\n\nSaturday",
  });
  const url = `${APP}/a/${id}`;
  await setup(editor, "editor");
  await expect(
    await page.request.put(APP + R.shares(String(id)), {
      headers: { "X-OA-Request": "1" },
      data: { email: "editor@example.test", role: "editor" },
    }),
  ).toBeOK();
  await Promise.all([page.goto(url), editor.goto(url)]);
  const doc = page.locator(".ProseMirror");
  const remote = editor.locator(".ProseMirror");
  await expect(remote).toContainText("Saturday picnic");
  await take("doc", doc.getByText("Saturday picnic"));
  await doc.click();
  await page.keyboard.press("Control+End");
  await take("edit", doc.getByText("Saturday", { exact: true }), {
    type: " at noon",
  });
  await expect(remote).toContainText("Saturday at noon");
  const line = doc.getByText(
    "Saturday at noon on the west lawn in River Park.",
  );
  await take("coedit", doc, {
    update: async () => {
      await remote.click();
      await editor.keyboard.press("Control+End");
      await editor.keyboard.insertText(" on the west lawn in River Park.");
      await expect(line).toBeVisible();
    },
  });
  await page.reload();
  await take("saved", line, "hold");
}

async function slides({ agent, page, take }: Scene) {
  const slides = [
    {
      id: "cover",
      title: "Saturday picnic",
      text: "River Park · West lawn",
      alt: [],
    },
    {
      id: "menu",
      title: "Lunch for six",
      text: "Sandwiches from the café · Fresh fruit · Lemonade",
      alt: [],
    },
  ];
  const entry = `<!doctype html><meta charset="utf-8"><style>${palette}
    .os-page {padding: 20vh 10vw; height:60vh; background:radial-gradient(circle at 88% 98%,#45815f 20%,transparent 20.1%),radial-gradient(circle at 70% 103%,#9fbf7f 26%,transparent 26.1%),radial-gradient(circle at 80% 64%,#ffc169 8%,transparent 8.1%)}
    h1 {font-size:8vw}p {font-size:2.5vw}small {font-size:1.6vw}
  </style><div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  ${slides.map(({ id, title, text }, i) => `<div class="os-page" data-idx="${i}" ${i ? "hidden" : ""}><main data-slide-id="${id}"><small>Field notes / 0${i + 1}</small><h1>${title}</h1><p>${text}</p></main></div>`).join("")}
  </div></div><span id="os-cur" hidden>1</span><script>
    window.addEventListener("keydown", ({key}) => {
      if (key !== "ArrowRight" && key !== "ArrowLeft") return;
      const index = Number(key === "ArrowRight");
      document.querySelectorAll(".os-page").forEach((el, i) => el.hidden = i !== index);
      document.querySelector("#os-cur").textContent = String(index + 1);
    });
  </script>`;
  const notes = "Remind everyone to bring a cup.";
  const { id } = await call(agent, "publish_artifact", {
    title: "Picnic plan",
    format: "slides",
    entry: "index.html",
    files: {
      "index.html": entry,
      "slides.json": JSON.stringify({ schemaVersion: 1, assets: [], slides }),
    },
    presenterNotes: { cover: notes },
  });
  await page.goto(`${APP}/a/${id}`);
  const present = page.getByRole("button", { name: "Present", exact: true });
  await expect(artifactFrame(page).getByText("Saturday picnic")).toBeVisible();
  await take("deck", present);
  await present.click();
  const open = page.getByRole("button", { name: "Presenter view" });
  await take("present", open);
  const [presenter] = await Promise.all([
    page.context().waitForEvent("page"),
    open.click(),
  ]);
  await expect(
    presenter
      .frameLocator('iframe[title="Next slide preview"]')
      .getByText("Lunch for six"),
  ).toBeVisible();
  await expect(
    presenter
      .frameLocator('iframe[title="Current slide preview"]')
      .getByText("Saturday picnic"),
  ).toBeVisible();
  await take("presenter", presenter.getByText(notes));
  await presenter.getByRole("button", { name: "Next", exact: true }).click();
  await take("next", artifactFrame(page).getByText("Lunch for six"), "hold");
  await presenter.close();
}

export async function formats(scene: Scene, editor: Page) {
  const { page, take, agent } = scene;
  await documentEdit(scene, editor);
  await slides(scene);
  const id = await publish(scene);
  await read(page, id);
  await take("dashboard", artifactFrame(page).locator("output"));
  await pack(scene);
  const other = await page.context().newPage();
  await read(other, id);
  const frame = artifactFrame(other);
  await take("reopen", frame.getByText("1 of 2 packed"));
  await take("upgrade", frame.locator("output"), {
    update: async () => {
      await call(agent, "publish_artifact", {
        id,
        format: "html",
        content: picnic({ title: "Park picnic" }),
      });
      await expect(
        other.getByRole("status").filter({ hasText: "Updated to version 2" }),
      ).toBeVisible();
      await expect(other.locator("iframe.oa-vframe")).toHaveCount(1);
      await expect(
        frame.getByRole("checkbox", { name: "Pack Blanket" }),
      ).toBeChecked();
      await expect(frame.getByText("Park picnic")).toBeVisible();
    },
  });
}
