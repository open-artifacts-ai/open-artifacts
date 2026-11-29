# Design collaboration

Choose **New Design** in the Library. The Welcome and Review boards start with one shared button component and one spacing token. Open **Properties** to edit a board title, an individual button label, the shared button corner radius, the spacing token, or the shared mark.

Open **Pages** beside the page tabs and choose **Add page** to organize a Design into separate pages. Choose **Rename page** in the same menu to change the current page name. Enter confirms the name. A failed save keeps the dialog and name available for retry. New pages start empty and can receive Desktop or Mobile Artboards.

Save properties together as one version. A field conflict shows the current value and keeps your draft. **Use current version as base** renews the draft's preconditions. Saving again applies the draft to that base. **Undo** in the open Properties panel reverses your saved change if its fields still match the saved revisions. Changes to other fields survive the undo.

Open **Versions** to view a fixed version or compare it with the current version. The comparison link contains both version numbers. Native Artboard previews fit the available comparison area. Choose Actual size to inspect at full resolution and Fit artboard to restore the overview. Select a board and switch between **A** and **B** at phone width. The version picker can compare any two numbers in the history.

Use **Insert** to add a Desktop or Mobile Artboard, or add a layer to the selected Artboard. Select an Artboard and choose **Artboard actions → Duplicate Artboard** to copy its layers, layout, and appearance next to the existing boards. The copy is selected after saving. Its layers have new IDs, so existing comments stay attached to the original. Choose **Preview Artboard** to open the selected board at its saved dimensions. Closing the preview returns focus to the toolbar and keeps the selection. **Artboard actions → Delete Artboard** asks for confirmation, removes its layers and clears incoming prototype links. **Undo** in Properties restores the Artboard and its links when those fields still match the deletion. Cancelling deletion returns focus to Artboard actions. After a successful deletion, focus returns to Insert when saving finishes, including when the page has no Artboards left.

In **Layers**, select a layer and choose **Duplicate layer** to copy it immediately after the original. Containers include their descendants. Text, appearance, shared style references and prototype links are preserved. The copied layers receive new IDs so comments continue to identify the originals. The copy becomes selected after saving. **Remove** asks for confirmation before deleting a selected layer and its descendants. Undo in Properties restores their layout, labels and appearance.

Open **Shared styles** in Properties to create or edit a named style. Select a layer and choose its **Shared style** to apply it. An empty property uses the inherited value when the style defines one. Enter a local value to override the style on that layer. Containers also expose **Wrap layers** so you can choose whether children stay in one line. Save properties to publish the shared changes and local overrides together.

Use **Width sizing** and **Height sizing** in Properties to choose **Fixed**, **Fill available space**, or **Hug contents**. Fixed uses the pixel value. Fill uses the parent’s available space and divides it between siblings set to fill in the same row or column. Hug follows the contents. Fill and Hug keep the stored pixel value so it returns if you switch back to Fixed. These controls also work in shared styles. For MCP, set `widthMode` or `heightMode` on the appearance. Existing designs without a sizing mode retain their original sizing.

In **Properties → Position**, choose **Flow** to place a layer using its parent's Grid or Flex layout. Choose **Free** to set its **X (px)** and **Y (px)** relative to the immediate parent's padding edge, just inside its border. Coordinates are whole pixels from −100,000 to 100,000. Free layers paint above Flow siblings and can extend beyond their container. The Artboard clips them on Canvas. Saved Preview can scroll toward positive overflow. Use Layers or Search to select and recover a fully clipped layer.

Switching to Free samples the layer's current size and local origin. Any effective Fill axis, or any Fixed axis without a size, becomes Fixed at the measured size. Other size modes stay as authored. Switching back to Flow retains the appearance. Changing the **Parent layer** of a Free layer samples its position relative to the destination before saving. A parent can shift when Flex repacks, so this preserves the screen position when the destination stays in place.

In Select mode, drag a selected Free layer or its **Move** handle. Use **Resize** to change its width or height. Each changed axis becomes Fixed. On either handle, an arrow key changes its axis by one pixel. Hold Shift for ten. Use **Save properties** or **Cancel** for numeric edits. A completed drag or key press makes one version when a value changes. Escape cancels an active drag. In Layers, **Send backward** and **Bring forward** order Free siblings. Phone-width review shows Position in read-only Properties.

Select a button and choose a **Prototype link** in Properties to jump to an Artboard when the button is activated in Preview. Choose **No link** to clear it. The selector lists Artboards by page. Save properties before opening Preview.

## Linked components

Select an ordinary container and choose **Create component** in Layers → Components. Name its Main and confirm. The selected container becomes its first linked instance. Existing layer IDs and comment targets stay in place. Select another Artboard and choose **Insert instance** under the Main to reuse it. Duplicate a selected instance from Layers to copy its local geometry and content overrides.

Instance Properties show the inherited value and indicate which labels and appearance fields have local overrides. Edit one section at a time and use **Save** or **Cancel**. Reset an overridden field, a layer, or the whole instance from Content overrides. Change the root’s Width or Height sizing independently and select **Inherit** to use the Main’s size again. Switching a root to Free measures its position and freezes Fill axes at their current pixel dimensions. A Free root cannot inherit Fill. To return to inherited Fill, change Position to Flow before saving the reset. You can also move or resize a selected Free root with the Canvas handles.

Choose **Edit Main** to work on the source tree. Use the ordinary layer tools and Properties to edit layout, text, images and button links. Save layer properties into the draft, then select **Save Main** to publish the complete definition in one version. Changes reach its instances while their local geometry and content overrides stay in place. **Cancel** discards the draft. The workspace returns to the board and selection you were editing.

**Detach instance** transfers its effective content and geometry to ordinary layers while keeping their IDs. Remove an instance through Layers to delete its projected children. A Main with linked instances can be deleted after you detach or remove them. Duplicate individual instances when a group or Artboard contains linked instances. Pinned review shows the saved appearance and realized layer anchors.

## Artboard interaction requirements

A person should be able to create, find, edit, and review an Artboard without knowing the canvas shortcuts. Keep the canvas, Layers, and Properties in sync so the current target is clear before any edit.

| Task | Acceptance criteria |
| --- | --- |
| Create and find | The empty canvas offers a visible way to add an Artboard. Desktop and Mobile choices show what they create. Adding an Artboard brings it into view, selects it, and makes the next action available. A named Artboard can be found and focused from the Artboards list even if it is off-screen. |
| Select and edit | The canvas and Layers highlight the same selection. Properties names the target and shows editable dimensions and background. Users can distinguish a selected Artboard from a selected layer. Escape exits the current interaction and returns focus predictably. |
| Move and resize | Dragging shows the new position or size before saving. Keyboard and numeric controls provide an equivalent path. Touch users can tell when a gesture will pan the canvas or move an Artboard, and can complete the task without hover. |
| Zoom and navigate | Zoom controls show the current scale and keep the target in view. Users can fit the selected Artboard or recover the full canvas. Labels and controls remain legible and usable at narrow widths. |
| Save and recover | Pending, saved, and failed states are distinguishable. A failed save or concurrent edit preserves the draft and offers a way to retry. Moving or resizing an Artboard can be undone. If saving its geometry fails, the Canvas keeps the position or size preview with Retry position or size and Discard change actions. Deleting one offers recovery and makes the scope clear. |
| Preview and review | A reviewer can open the selected Artboard, see its saved dimensions and background, follow a prototype link, and return to the canvas with context intact. Comments and fixed versions identify the Artboard and version being reviewed. |

Replay the full flow with the Portal service directory on desktop and at phone width. Create two Artboards, find one by name, select it, resize it, recover from a failed save, then preview a saved version. Repeat the editing steps using only the keyboard. Verify that a viewer with read-only access can navigate and review the design, and that editor-only controls do not imply they can save changes.

## MCP

- `design_create` starts the same two boards as the Library. Pass a UUID as `requestId` and reuse it if the response is lost.
- `design_inspect` returns the version, renderer, field values and opaque revisions. Pass `version` to read a fixed version.
- `design_apply` takes `id`, `baseVersion`, `requestId` and a batch of `{ field, revision, value }` changes. Use the base version and field revisions from the same inspect response.
- `design_undo` takes `id`, the version of your change and a new `requestId`. It checks all affected fields before publishing the inverse.
- Reuse the same UUID when retrying the same mutation. The identifier belongs to the artifact, account and credential. A different mutation with that identifier returns a conflict.

### Linked components through MCP

Use `design_apply` with either `changes` or `componentOp`. Take `baseVersion`, `native.components.revision` and, for structural operations, `native.layout.revision` from the same full `design_inspect` response. Before the first component edit, use `componentsRevision: null`. Give each new intent a request UUID and keep every UUID in that payload unchanged when retrying it.

1. Create a native Design with an ordinary container and a heading child on a desktop Artboard, and a second Artboard on another page. Inspect it. Submit `componentOp: { kind: "createFromSelection", boardId, rootLayerId, definitionId, name, nodeIdsByLayerId, layoutRevision, componentsRevision }`. Supply fresh definition and node IDs. Key the map by every layer ID in the selected subtree. The selected root and child keep their realized IDs.
2. Inspect the saved version. Submit `{ kind: "insertInstance", boardId: mobileId, definitionId, layerIds, rootSize: { width: { mode: "fixed", px: 280 } }, layoutRevision, componentsRevision }` as the next `componentOp`. Key `layerIds` by every definition node ID. Allocate a fresh layer UUID for each value. The UUID mapped from the definition root is the new instance ID.
3. Inspect again. Submit `{ kind: "updateDefinition", definitionId, name, nodes, addedLayerIdsByInstance: {}, componentsRevision }` with the full ordered definition tree. Edit the root's local appearance, for example to set its padding to 24. Preserve existing node IDs. For new nodes, supply their fresh layer IDs separately for every current instance in `addedLayerIdsByInstance`. An unused definition accepts an empty map.
4. Inspect again. To position the instance relative to its parent, submit `{ kind: "setInstanceGeometry", instanceId, layoutRevision, componentsRevision, placement: { mode: "free", x: 18, y: 24 }, rootSize: { width: { mode: "fixed", px: 280 } } }`. Supply explicit Fixed pixel values for any inherited Fill or missing Fixed size being converted. Omit an axis to keep its setting. Set it to null to inherit. Set `placement: null` to return to Flow.
5. Read the saved result with `design_inspect` using `boardId` and the returned version. Repeat with an earlier version to compare. Scoped `resolvedElements` contains effective labels, appearance, links, placement and the realized IDs. Linked layers include `provenance` with definition, instance and definition member IDs. The raw board, revision maps and relevant component records remain separate. Scoped comments include anchors on layers that exist in that saved board. Use full comment inspection to find anchors whose targets were removed.
6. To reverse the geometry change with the same actor, call `design_undo` with the version it published and a fresh request UUID. Later changes to guarded fields can prevent Undo. Earlier versions keep their saved HTML and assets.

Read a fresh snapshot before applying another intent. `setOverride` changes an instance member's label or supported appearance keys. `resetOverrides` clears content overrides. Root sizing and placement have their own controls through `setInstanceGeometry`. To retain realized IDs while unlinking an instance, submit `detachInstances`. A definition can be deleted after its linked instances have been detached or removed. For immutable images in a definition, upload the original image and reference the returned path in the node's appearance, with the upload ID in the same apply request. The file remains associated with the Design while a definition references it, even when that definition has no instances.

The canonical source gains an optional versioned `components` field and a raw `instance` layer kind. Update the server, dashboard and MCP clients together when deploying component support. Older strict source parsers can still read versions created before these fields appear. Saved HTML uses the rendered version. A full layout write on current sources must preserve existing instance markers and their placement.

### Reorder, edit text and measure geometry

Drag a selected Flow layer on the Canvas or use its **Reorder** handle in Layers. The insertion line shows the Flow slot that will receive the layer on release. With the handle focused, press Space to grab, use arrows or Home and End, then press Enter or Space to drop. Escape cancels. Free siblings keep their positions. For heading, text and button layers, double-click, press F2 or choose **Edit text on Canvas**. The inspector and Canvas share the label draft. Save or press Enter after text composition completes. Escape cancels outside composition.

Free Move and Resize show guides for nearby Artboard and sibling edges or centers. Hold Alt to move without snapping. Keyboard nudging and numeric fields use exact design pixels. Select multiple layers for **Group** or one container for **Ungroup**. **Align layers** offers six edge and center actions. With a mixed selection, **Keep Flow layers in place** uses the Flow members as references. Review the candidate and save it explicitly. The preview verifies the current Artboard viewport and can show changes to surrounding Flow. It preserves children and linked instance IDs. A comment on a removed wrapper keeps its original anchor and history.

For REST and MCP, send one `componentOp` of kind `editMeasuredGeometry` with the inspected `baseVersion`, opaque layout and components revisions, `boardId`, and the typed `edit` for Group, Ungroup or Align. Omit raw `changes` when sending a named operation. Member patches use the authored IDs, destination-local integer placement and only the size axes that need explicit Fixed values. The server derives structural changes and checks how the preview depended on labels, styles, components and layout. On a stale dependency, inspect and measure again. Retry a lost response with the same request UUID and unchanged operation. Within **Edit Main**, the corresponding measured operation is carried by `updateDefinition`, including new realized-ID mappings for a group wrapper. Conditional Undo reverses the author’s transaction and preserves unrelated later edits.

### Agent authoring and preview

To author an initial design in one MCP call, pass `pages` to `design_create`. Use the page and Artboard structure below, with optional `label` and `appearance` on each element. Give every page, Artboard, and layer a fresh UUID. Put parent containers before their children and refer to them with `parentId`. New Artboards default to transparent. Unstyled containers start without wrapping. An image file can be uploaded after creation.

Pass `boardId` to `design_inspect` to get one Artboard, its active text and appearance revisions, and any shared styles. To replace the layout, inspect the full Design first. On installations with server browser rendering enabled, also pass `preview: true` to get the saved Artboard as WebP and inspect `structuredContent.preview`. The dimensions are CSS pixels. The `overflow` array identifies layers whose bounds extend beyond the Artboard or whose content exceeds their own box. The screenshot clips to the Artboard viewport. If the preview browser is busy, wait for the retry interval returned by the tool.

To update only a button's corner radius, send one change with its `appearance.<id>` field and current appearance revision, `merge: true`, and `value: { "radius": 16 }`. A merge still checks the entire appearance revision, so a concurrent edit to the same element's appearance returns a conflict. Omit `merge` to replace the appearance or clear it with `value: null`.

For a recurring appearance, declare a named entry in `styles` when creating the Design and reference it as `appearance.style` on each layer. For example, a service button could use `{ "style": "service", "radius": 16 }` to inherit the shared colors while overriding its radius. To restyle every layer that references the name, submit the updated `styles` map as one change using the inspected styles revision. An edit cannot leave a layer referencing a missing style.

When accepting the workflow on a hosted instance, create a private scratch design with desktop and mobile Artboards, a container and a shared button style. Inspect and preview the mobile Artboard, then extend one layer past its edge and confirm the next saved preview identifies that layer. Apply a local corner-radius override and a shared color change, then check both Artboards and reopen the original pinned version. Confirm the preview contains an actual WebP image and reports the expected dimensions at the deployed revision.

### Blank canvases and element handoff

Create with `design_create` and `template: "blank"`. Use `design_inspect` to get the layout revision. In `design_apply`, set the `layout` field to the ordered array of pages. Each page has `id`, `name` and `boards`. Each board has `id`, `name`, `device` (`desktop` or `mobile`) and `elements`. An element has `id` and `kind` (`heading`, `text`, `button`, `input`, `rectangle`, `ellipse`, `container` or `image`). A button can set `targetBoardId` to link to an existing artboard. Give every new page, board and element a fresh UUID. Keep IDs when moving or reordering content.

New Artboards created on the Canvas start empty. Choose a layer kind from **Insert** to add it to the selected Artboard or container. **Layers** shows the hierarchy and lets you select, move, reparent and remove individual layers. Open **Properties** to edit text, dimensions and appearance. Containers support horizontal and vertical layout, alignment, gap and padding. Images can use a built-in mark or an original still PNG, JPEG or WebP file up to 25 MiB, 8,192 px on either side, and 32 megapixels.

New Artboards have an edge-to-edge transparent surface. Set **Background** in **Properties**, or set the Artboard's `background` in the MCP layout to `"transparent"` or a six-digit hex color such as `"#ffffff"`. Omitting it on an existing Artboard keeps the saved surface. An older Artboard with no background setting keeps its original layout until you set a background in a new version.

For MCP, `parentId` points to a container earlier in the same Artboard. Siblings render in array order. The edge-to-edge surface starts content at the top. On legacy Artboards, `mode: "authoring"` controls top alignment. Use `appearance.<id>` with the revision from `native.appearance[id]` (or `null` if absent) to replace one element's appearance object. Omitted properties use defaults. Clear an element's appearance with `value: null` in the batch that removes it. Text and appearance have independent revisions. Layout changes share the layout revision.

Set `placement: { "mode": "free", "x": 216, "y": 8 }` on an element in `native.layout.value` to place it 216 pixels right and 8 down from its immediate parent's padding edge. Omit `placement` for Flow. For example, pair a 240-pixel-wide service card and its Flow button with a Free badge using `appearance: { "widthMode": "fixed", "width": 72, "heightMode": "fixed", "height": 24 }` at creation. Effective Fill and explicit Fixed without a dimension are invalid for Free layers, including when inherited from a shared style.

Use full `design_inspect` before replacing layout. Copy its layout value and preserve placement and all other authored fields on layers you aren't editing. Use the returned opaque layout revision. Resize a Free layer with one `design_apply` batch containing the unchanged layout with its revision and the layer's appearance change with its appearance revision. This advances both revisions, so an earlier layout edit can no longer be undone. Undo preserves unrelated edits and reports a conflict if the restored placement would be invalid under newer sizing or styles.

To attach an image through MCP, hash the original file with SHA-256 and call `create_upload` with the Design's `artifactId`, the hash as `sha256`, and a path of the form `design/assets/<lowercase-sha256>.png` (or `.jpg` / `.webp`). PUT the unchanged bytes to the returned URL. Set `image` in `appearance.<id>` to that exact path and pass `uploads: { "<path>": "<uploadId>" }` with the same `design_apply` request. Use the same request ID when retrying an unchanged commit. Images in the current version can be reused by path without uploading. Image replacement creates a new reference, while fixed versions and conditional Undo retain access to the original bytes under the artifact's ACL. The server validates image structure, MIME type, dimensions and the upload's SHA-256. A validation error leaves the current version intact. The original bytes are stored. Preview the image to confirm the browser can decode and display it.

Use **Retry save** beside the image field after a retryable error. To replace the upload while preserving the rest of the draft, use **Choose another image**. Cancelling the picker retains the pending upload. In MCP, retry the unchanged command with the same request ID and upload ID. To replace the failed upload, use the new path and upload ID in the batch and submit it with a new request ID.

Saved legacy inline images and existing references are carried forward without migration or rewriting. If the Canvas cannot display an existing image, it shows an unavailable state. Editors can open the selected image’s upload controls to replace it, and fixed-version viewers see the diagnosis.

In the same batch, include `element.<id>` with `revision: null` and the text value for every new element. For a removed element, send its current revision and `value: null`. To edit text alone, send the element field with the revision from `native.elements[id]`. Layout edits share a revision, and each element's text has its own revision. A canvas supports up to 12 pages, 12 artboards and 96 active elements. The source retains up to 256 element IDs, including removed elements.

In the viewer, select a canvas element and choose **Edit element** or **Comment on element**. Clicking a comment's quote reselects its element, including after it moves to a different artboard. In MCP, call `design_inspect` with `includeComments: true` and omit `version` to read the latest snapshot and open threads. Match the thread's `anchor.elementId` to `native.elements`, then use that field's revision and the inspected version for the next edit. The quote records the original text. A missing label marks a removed target.

Open views following Current update in place, keeping text and comment drafts on their original base. The Updated notice stays visible while a menu, dialog or comment editor is open. A pinned view or comparison keeps its version numbers. If an artboard exists on only one side of a comparison, the other side shows that it is absent.

Browser sessions and agent credentials use the same Artifact ACL and version service. The generated HTML, typed source, shared mark and renderer identifier live in the same immutable version manifest. Full-version Restore reuses the target's rendered files and resets the baseline for in-flight property edits. On a native canvas it keeps the restored elements and records any IDs introduced later as removed, so old comments cannot attach to unrelated elements. The property Undo action checks only the affected fields.

The history limit counts all 256 used element IDs, including those left behind by Restore. An edit that would exceed it returns `bad_request` with `details.reason: "design_element_history_full"`; existing elements can still be edited or removed. Server-generated Design files have a 256 KiB combined budget to account for HTML escaping. Ordinary inline publishing keeps its 128 KiB limit.

## Verification

```sh
pnpm --filter @oa/server build
pnpm --filter @oa/server typecheck
pnpm --filter @oa/dashboard typecheck
pnpm --filter @oa/dashboard test
pnpm --dir apps/server exec vitest run test/design.test.ts test/route-policy.test.ts test/mcp.tools.test.ts test/artifacts.api.test.ts test/skill.test.ts test/content-host.test.ts test/content-host.sandbox.test.ts
pnpm --dir apps/server exec vitest run -c vitest.authz.config.ts test/authz.surface-matrix.test.ts
pnpm --dir apps/dashboard exec playwright test -c playwright.real.config.ts design.spec.ts
```

The Playwright flows use the real dashboard, Worker, local D1 and R2, and a PAT-authenticated MCP client over HTTP. The sample flow covers isolated boards, independent property edits from a common base, deduplication, conditional undo, a retained and rebased conflict draft, pinned asset bytes, and comparison at 390 px. The authoring flow builds desktop and mobile settings layouts entirely through Canvas controls, saves a raster image, and checks that a later MCP edit changes only the mobile action. It reopens the current and fixed versions and checks a retained conflict draft and conditional undo. The separate handoff flow checks structural changes from MCP, human edits and anchored comments, live updates in another tab, version ACLs and a comparison that stays pinned after a commit. The server tests exercise concurrent requests, atomic rejection of a multi-field batch, author isolation, direct write permissions, and whole-version restore.

Local verification passed on Chromium and WebKit, with 357 server regression tests, 2,642 authorization tests and 1,743 dashboard tests. The build and both typechecks passed. The screenshots use a separate local fixture and were checked in Orca.

[Desktop Properties](design-collaboration-assets/desktop.png) · [Mobile A/B comparison](design-collaboration-assets/mobile.png)

### Commit recovery

A publish whose D1 reply is lost checks the primary for the exact manifest written by that attempt. A matching version is usable immediately. If the primary cannot confirm the outcome, the error remains retryable and the attempt's R2 files are retained. Files from a confirmed rollback are cleaned up. An unresolved attempt that never committed can leave unreferenced R2 files until the artifact is purged. An abandoned creation may require storage maintenance.

### Server and content worker compatibility

Migration 0062 adds native Design flags to artifacts and versions. Design-aware workers report `design` and serve the generated preview while retaining `design/project.json` as the typed version entry. Run the forward migration before starting that worker pair.

After the first Design write, rolling back either worker degrades Design availability. An older app can list the artifact as HTML, and an older content worker can serve the typed JSON as the default view. Direct authorized preview files and fixed version bytes remain available. D1 rejects old generic writes and restores to a Design atomically, including their version bump. Existing metadata settings still obey the same access rules.

Roll forward with both Design-aware workers to restore full behavior. Already cached responses can follow their normal cache lifetime, up to five minutes for signed responses. An artifact indexed by old code can need reindexing on the forward version. Keep the database flags and version manifests during rollback and forward recovery. An experimental local Design migration history requires a fresh disposable fixture to validate this upgrade.

The review follow-up passed 331 server regressions, 2,642 authorization cases, 42 targeted dashboard tests, and the real Design workflow in Chromium and WebKit. The reviewer recorded the legacy Chromium artifact suite at 3/7 on both the parent and the reviewed commit. That suite was outside the follow-up.
