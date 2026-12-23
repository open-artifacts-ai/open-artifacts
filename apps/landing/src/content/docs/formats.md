---
title: Formats
description: Choose a live page, a document you can write together, a slide deck or a file to review.
order: 10
section: Guides
---

<!-- Tutorial video goes here when the recording is ready. -->

## Make an interactive HTML page

Use HTML when you want people to do something on the page. Try this in a [connected AI app](/docs/connect-agents/).

> Publish a private HTML checklist for our picnic. Use Open Artifacts live data so I can check off a task, close the page and find it checked when I come back.

Check an item, then open the same link in another tab. Ask your agent to add a heading and publish a new version of the same page. The checked item should stay checked because the data belongs to the page across versions.

The page uses `window.openArtifacts`. Ask for `db` to share a list across readers, or `storage` for personal settings such as a filter. Before [sharing a page](/docs/sharing/), choose who can change its live data. See the [Runtime API](/docs/runtime-api/) for examples.

## Write together in a Doc

Choose **New → Doc** in the Library, or ask your agent to publish a Doc with a first draft. Open the same link with another editor. You can both type while your agent edits a paragraph. Changes appear live and save automatically.

For a review, ask the agent to suggest a change to an existing sentence. When suggesting is enabled, open **Comments** and choose **Accept** or **Reject** for each suggestion.

Collaborative Docs are generally available on hosted workspaces and self-hosted instances on a paid plan. Agents create them with `format: "doc"` and make changes with [`edit_doc`](/docs/mcp-tools/#docs).

## Edit a slide

If your deck supports object editing, switch to **Editing**. Select a thumbnail, then choose a text block or shape on the slide.

1. Drag the selection to move it. Use the arrow keys for small adjustments or hold **Shift** to move ten pixels at a time.
2. Drag a corner to resize it, or use **Size** to enter dimensions. Choose **Color** to change the selected text or shape.
3. Choose **T Text** (**T** on narrow screens) or **Shape** to add an object. Use **Undo** to reverse the last change.

If a save fails, choose **Retry** to keep your work. **Discard** drops the failed change. If another version arrived, check your unsaved work before reloading the latest version.

## Present a Slides deck

Choose **New → Slides** or ask an agent to [publish a deck](/docs/mcp-tools/#publishing-slides). Use **Read slide text** to review the words without playing the deck.

1. Select **Present** to open the audience view. Use the arrow keys to step through the deck.
2. If you can edit the deck, select **Presenter view**. A second window shows the current slide, what's next, your speaker notes and a timer.
3. Share only the audience window on a call. Press **Escape** to leave the presentation.

Keep speaker notes in the notes field. Agents use `presenterNotes` for this. Anyone who can view the deck can download the slide files, including any notes written into the HTML.

### Present live to an audience

When live presentation is enabled on your workspace, editors can sync slide changes to everyone watching in real time:

1. Open the presenter console and select **Go live**. The header shows a live viewer count.
2. Select **Copy live link** to share the `?live=1` view directly. Readers who already have the deck open see a banner with **Join live**.
3. As you advance slides or blank the screen, every viewer follows along automatically.
4. To switch to another device, such as a phone remote, open the presenter console there and select **Take control here**.

## Review a file

Choose **New → Upload files** in the Library, or ask your agent to publish a file.

- **Markdown** renders headings, lists and links. It's a good fit for a README or meeting notes you keep in a text file.
- **Code** shows the source with syntax highlighting. Use it when you want feedback on the code itself.
- **PDF** keeps the page layout. Select a passage or pin a comment beside a figure.
- **Images** let you pin feedback directly on a screenshot, diagram or photo.

See [Asks and comments](/docs/asks-and-comments/) to get a decision on a specific part of the work.
