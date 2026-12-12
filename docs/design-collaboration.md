# Design collaboration

Design is available only when the instance's Quonfig runtime flag `design.enabled` is on. Its production default is off: Design API/MCP mutations and inspection are refused, and the dashboard hides Design creation and editing controls. Local development and test installs can opt in with `FLAG_OVERRIDES=design.enabled`.

Choose **New Design** in the Library. The Welcome and Review boards start with one shared button component and one spacing token. In the sample, open **Properties** to edit a board title, an individual button label, the shared button corner radius, the spacing token, or the shared mark.

## Workspace

The shared header contains artifact and version navigation. The native workspace has a **Pages and layers** sidebar, a Canvas with a tool dock, and a **Properties** sidebar with **Design** and **Inspect** tabs. Design edits the current selection. Inspect shows saved geometry and appearance, offers **Copy CSS**, and identifies the Main and realized IDs for linked layers.

Use **Search layers** to find a layer by name. Results include page, Artboard and hierarchy context so layers with the same name can be distinguished. Selecting a result changes the selection without moving the camera. Use **Locate selection** to bring it into view, or use the Artboards list to locate a named board. Each page retains its camera as you switch pages.

Open **Pages** beside the page tabs and choose **Add page** to organize a Design into separate pages. Choose **Rename page** in the same menu to change the current page name. Enter confirms the name. A failed save keeps the dialog and name available for retry. New pages start empty and can receive Desktop or Mobile Artboards.

Save properties together as one version. A field conflict shows the current value and keeps your draft. **Use current version as base** renews the draft's preconditions. Saving again applies the draft to that base. **Undo** in the open Properties panel reverses your saved change if its fields still match the saved revisions. Changes to other fields survive the undo.

Open **Versions** to view a fixed version or compare it with the current version. The comparison link contains both version numbers. Native Artboard previews fit the available comparison area. Choose Actual size to inspect at full resolution and Fit artboard to restore the overview. Select a board and switch between **A** and **B** at phone width. The version picker can compare any two numbers in the history.

Use **Artboard and container** in the dock to add a Desktop or Mobile Artboard. The dock also offers text tools and **Shapes and controls**, including Rectangle and Ellipse. Select an Artboard, layer or container to target insertion. The **Design** panel for a shape puts width, height and fill first, with radius for rectangles.

With an Artboard selected, choose **Preview Artboard** in the Properties sidebar to open its saved HTML at the saved dimensions. Focus moves to the dialog heading. Close the dialog with Escape to return focus to the Preview button and keep the selection. Use **Artboard actions** in the dock to duplicate or delete a selected Artboard. Duplication selects the copy and gives its layers fresh IDs, so comments stay attached to the original. For an Artboard containing linked instances, create the destination Artboard and insert or duplicate the linked instances individually. Deletion asks for confirmation, removes the layers and clears incoming prototype links. Conditional Undo restores the Artboard and links. Cancelling deletion returns focus to Artboard actions.

The zoom menu includes **Fit all Artboards** and a percentage field from 8% to 200%. With focus on the Canvas, press V for Select, H for Pan Canvas, or Shift+1 to fit the page. Ctrl or Cmd with +, −, or 0 zooms in, zooms out, or returns to actual size. The Design and Inspect tabs support Left, Right, Home and End. Properties drafts stay bound to their original targets as you navigate. Escape cancels a property edit and returns focus to its eligible field.

At phone widths, use **Pages and layers** to choose or locate a board and use **Read-only properties** to inspect it. Open **Comments** and activate an anchored quote to locate its layer, including linked layers. Closing the drawer returns focus to its opener. Use Versions for pinned review and the comparison’s **Preview** tab for saved HTML with A/B switching. The compact workspace is read-only.

In **Layers**, select a layer and choose **Duplicate layer** to copy it immediately after the original. Containers include their descendants. Text, appearance, shared style references and prototype links are preserved. The copied layers receive new IDs so comments continue to identify the originals. The copy becomes selected after saving. **Remove** asks for confirmation before deleting a selected layer and its descendants. Undo in Properties restores their layout, labels and appearance.

Open **Shared styles** in Properties to create or edit a named style. Select a layer and choose its **Shared style** to apply it. An empty property uses the inherited value when the style defines one. Enter a local value to override the style on that layer. Containers also expose **Wrap layers** so you can choose whether children stay in one line. Save properties to publish the shared changes and local overrides together.

Use **Width sizing** and **Height sizing** in Properties to choose **Fixed**, **Fill available space**, or **Hug contents**. Fixed uses the pixel value. Fill uses the parent’s available space and divides it between siblings set to fill in the same row or column. Hug follows the contents. Fill and Hug keep the stored pixel value so it returns if you switch back to Fixed. These controls also work in shared styles. For MCP, set `widthMode` or `heightMode` on the appearance. Existing designs without a sizing mode retain their original sizing.

In **Properties → Position**, choose **Flow** to place a layer using its parent's Grid or Flex layout. Choose **Free** to set its **X (px)** and **Y (px)** relative to the immediate parent's padding edge, just inside its border. Coordinates are whole pixels from −100,000 to 100,000. Free layers paint above Flow siblings and can extend beyond their container. The Artboard clips them on Canvas. Saved Preview can scroll toward positive overflow. Use Layers or Search to select and recover a fully clipped layer.

Switching to Free samples the layer's current size and local origin. Any effective Fill axis, or any Fixed axis without a size, becomes Fixed at the measured size. Other size modes stay as authored. Switching back to Flow retains the appearance. Changing the **Parent layer** of a Free layer samples its position relative to the destination before saving. A parent can shift when Flex repacks, so this preserves the screen position when the destination stays in place.

In Select mode, drag a selected Free layer or its **Move** handle. Use **Resize** to change its width or height. Each changed axis becomes Fixed. On either handle, an arrow key changes its axis by one pixel. Hold Shift for ten. Use **Save properties** or **Cancel** for numeric edits. A completed drag or key press makes one version when a value changes. Escape cancels an active drag. In Layers, **Send backward** and **Bring forward** order Free siblings. Phone-width review shows Position in read-only Properties.

Select a button and choose a **Prototype link** in Properties to jump to an Artboard when the button is activated in Preview. Choose **No link** to clear it. The selector lists Artboards by page. Save properties before opening Preview.

Use **Make a copy** in the artifact menu to start an independent Design from the version you are viewing. The copy starts at version 1 with the saved source, generated HTML and image bytes. It is private by default. The artifact copy dialog controls whether eligible shares and comments are copied.

## Linked components

Select an ordinary container and choose **Create component** in Layers → Components. Name its Main and confirm. The selected container becomes its first linked instance. Existing layer IDs and comment targets stay in place. Select another Artboard and choose **Insert instance** under the Main to reuse it. Duplicate a selected instance from Layers to copy its local geometry and content overrides.

Instance Properties show the inherited value and indicate which labels and appearance fields have local overrides. Edit one section at a time and use **Save** or **Cancel**. Reset an overridden field, a layer, or the whole instance from Content overrides. Change the root’s Width or Height sizing independently and select **Inherit** to use the Main’s size again. Switching a root to Free measures its position and freezes Fill axes at their current pixel dimensions. A Free root cannot inherit Fill. To return to inherited Fill, change Position to Flow before saving the reset. You can also move or resize a selected Free root with the Canvas handles.

Choose **Edit Main** to work on the source tree. Use the ordinary layer tools and Properties to edit layout, text, images and button links. Save layer properties into the draft, then select **Save Main** to publish the complete definition in one version. Changes reach its instances while their local geometry and content overrides stay in place. **Cancel** discards the draft. The workspace restores the originating page, selection, camera and eligible focus target.

If another editor saves Main first, **Use current version as base** compares the original definition, your draft and the latest definition. It preserves unrelated concurrent changes. If both sides changed the same value incompatibly, the workspace lists the overlaps and keeps your draft open. Measured edits inside Main start from a saved, current definition. After a successful apply or Undo, Current waits for native source at the confirmed version before enabling the next authoring operation. A revision conflict can also require a newer source. Pinned review keeps its explicit version.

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
- `design_apply` takes `id`, `baseVersion`, `requestId` and exactly one of `changes` or `componentOp`. A field batch contains `{ field, revision, value }` entries. Use the base version and revisions from the same inspect response.
- `design_undo` takes `id`, the version of your change and a new `requestId`. It checks all affected fields before publishing the inverse.
- Reuse the same UUID when retrying the same mutation. The identifier belongs to the artifact, account and credential. A different mutation with that identifier returns a conflict.

For `design_inspect` with `preview: true`, pass an Artboard ID and use an Artboard no larger than 1024px per side. Preview requires publish permission; ordinary read inspection remains available to read-only viewers. Rendering attempts have separate limits of five per user and twenty per instance per UTC day, while preview and background thumbnails respect the same physical launch gap. A preview that exceeds the MCP inline payload budget returns a bounded link instead of embedding the image.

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

Drag a selected Flow layer on the Canvas or use its **Reorder** handle in Layers. The insertion line marks the destination Flow slot. With the handle focused, press Space to grab, use arrows or Home and End, then press Enter or Space to drop. Both paths preserve each moved subtree, including linked roots, and retain interleaved Free slots. Escape, invalid drops and unchanged order create no version.

For headings, text and buttons, double-click the layer, press F2, or choose **Edit text on Canvas**. Ordinary text shares its draft with the inspector. Editing projected text saves a local label override on that instance member. Pasted content is plain text, with line breaks collapsed to spaces. Choose **Save** or press Enter after composition. The Enter or Escape that ends IME composition does not save or cancel the draft. Escape outside composition cancels. A conflicting or removed target keeps its text available to copy.

Free Move and Resize snap to nearby Artboard or visible sibling edges and centers. Resize snaps the moving edge. A guide engages within 6 screen pixels and holds within 9. Saved placement remains in whole design pixels. Hold Alt during the gesture to bypass snapping. Keyboard nudging and numeric fields use exact design pixels.

Select multiple independent layers for **Group** or one ordinary container for **Ungroup**. **Align layers** offers horizontal and vertical start, center and end. In a mixed alignment, **Keep Flow layers in place** uses them as references. Review the staged layout before saving, including changes to surrounding Flow. Group and Ungroup preserve member IDs and subtrees, including linked instances. Ungroup rejects placement combinations that would invert member paint order. A comment on a removed wrapper retains its original anchor and history. If the geometry cannot be represented in the destination, the preview blocks saving.

#### Measured edit payload

POST to `/api/v1/artifacts/{id}/design` with `requestId`, `baseVersion` and the `componentOp` below. The MCP `design_apply` call takes the same body plus `id`. REST GET on the same path, optionally with `?version=N`, or unscoped `design_inspect` supplies the snapshot.

```ts
{
  kind: "editMeasuredGeometry",
  boardId,
  layoutRevision,      // native.layout.revision
  componentsRevision,  // native.components.revision, or null if absent
  edit
}
```

Every `edit` has `rootIds` and a `patches` map with exactly one entry per distinct editable root ID. Use ordinary layer IDs and linked instance root IDs on the Artboard. Roots must be independent, so a selection cannot contain both an ancestor and its descendant.

| `edit.kind` | Additional fields |
| --- | --- |
| `group` | `wrapper: { id, label, appearance, placement? }`. Use a fresh wrapper UUID. The server inserts the container under the lowest common parent, or at the Artboard level. The appearance can set dimensions and sizing modes, padding, gap, direction, wrap, align and justify. |
| `ungroup` | `wrapperId` for the ordinary container. List all of its direct children in `rootIds`. |
| `align` | `axis: "x" \| "y"` and `edge: "start" \| "center" \| "end"`. Supply the measured patch for each root, using an empty patch where no value changes. |

A patch is `{ placement?, width?, height? }`. Set `placement` to `{ mode: "free", x, y }` with integer coordinates in the destination parent, or to `null` for Flow. Omitting it keeps the existing mode and coordinates. A Free layer moved to a different parent needs an explicit destination placement. Supply only the axes that need explicit Fixed sizes, each an integer from 1 to 4096. The server applies the measured values and derives the structural changes. See the [shared Design schemas](../packages/shared/src/design.ts) and [REST handlers](../apps/server/src/routes/artifacts.ts).

Inside **Edit Main**, use `componentOp.kind: "updateDefinition"` with the resulting definition and the additional `measured: { layoutRevision, edit }` object. Use definition node IDs in the edit. A new wrapper needs a fresh realized ID for each current instance, supplied in `addedLayerIdsByInstance`.

The server checks layout, component and relevant appearance, label and style dependencies against the base before committing. If a dependency changed, inspect and measure again. A no-op returns `design_no_changes` without a version. Retry a lost response with the same UUID and unchanged payload. Conditional Undo reverses the guarded transaction for the original actor and preserves unrelated later edits.

### Agent authoring and preview

To author an initial design in one MCP call, pass `pages` to `design_create`. Use the page and Artboard structure below, with optional `label` and `appearance` on each element. Give every page, Artboard, and layer a fresh UUID. Put parent containers before their children and refer to them with `parentId`. New Artboards default to transparent. Unstyled containers start without wrapping. An image file can be uploaded after creation.

Pass `boardId` to `design_inspect` to get one Artboard, its active text and appearance revisions, and any shared styles. To replace the layout, inspect the full Design first. On installations with server browser rendering enabled, also pass `preview: true` to get the saved Artboard as WebP and inspect `structuredContent.preview`. The dimensions are CSS pixels. The `overflow` array identifies layers whose bounds extend beyond the Artboard or whose content exceeds their own box. The screenshot clips to the Artboard viewport. If the preview browser is busy, wait for the retry interval returned by the tool.

To update only a button's corner radius, send one change with its `appearance.<id>` field and current appearance revision, `merge: true`, and `value: { "radius": 16 }`. A merge still checks the entire appearance revision, so a concurrent edit to the same element's appearance returns a conflict. Omit `merge` to replace the appearance or clear it with `value: null`.

For a recurring appearance, declare a named entry in `styles` when creating the Design and reference it as `appearance.style` on each layer. For example, a service button could use `{ "style": "service", "radius": 16 }` to inherit the shared colors while overriding its radius. To restyle every layer that references the name, submit the updated `styles` map as one change using the inspected styles revision. An edit cannot leave a layer referencing a missing style.

When accepting the workflow on a hosted instance, create a private scratch design with desktop and mobile Artboards, a container and a shared button style. Inspect and preview the mobile Artboard, then extend one layer past its edge and confirm the next saved preview identifies that layer. Apply a local corner-radius override and a shared color change, then check both Artboards and reopen the original pinned version. Confirm the preview contains an actual WebP image and reports the expected dimensions at the deployed revision.

### Blank canvases and element handoff

Create with `design_create` and `template: "blank"`. Use `design_inspect` to get the layout revision. In `design_apply`, set the `layout` field to the ordered array of pages. Each page has `id`, `name` and `boards`. Each board has `id`, `name`, `device` (`desktop` or `mobile`) and `elements`. An element has `id` and `kind` (`heading`, `text`, `button`, `input`, `rectangle`, `ellipse`, `container` or `image`). A button can set `targetBoardId` to link to an existing artboard. Give every new page, board and element a fresh UUID. Keep IDs when moving or reordering content.

New Artboards created on the Canvas start empty. Choose a layer kind from the dock to add it to the selected Artboard or container. **Layers** shows the hierarchy and lets you select, move, reparent and remove individual layers. Open **Properties** to edit text, dimensions and appearance. Containers support horizontal and vertical layout, alignment, gap and padding. Images can use a built-in mark or an original still PNG, JPEG or WebP file up to 25 MiB, 8,192 px on either side, and 32 megapixels.

New Artboards have an edge-to-edge transparent surface. Set **Background** in **Properties**, or set the Artboard's `background` in the MCP layout to `"transparent"` or a six-digit hex color such as `"#ffffff"`. Omitting it on an existing Artboard keeps the saved surface. An older Artboard with no background setting keeps its original layout until you set a background in a new version.

For MCP, `parentId` points to a container earlier in the same Artboard. Siblings render in array order. The edge-to-edge surface starts content at the top. On legacy Artboards, `mode: "authoring"` controls top alignment. Use `appearance.<id>` with the revision from `native.appearance[id]` (or `null` if absent) to replace one element's appearance object. Omitted properties use defaults. Clear an element's appearance with `value: null` in the batch that removes it. Text and appearance have independent revisions. Layout changes share the layout revision.

Set `placement: { "mode": "free", "x": 216, "y": 8 }` on an element in `native.layout.value` to place it 216 pixels right and 8 down from its immediate parent's padding edge. Omit `placement` for Flow. For example, pair a 240-pixel-wide service card and its Flow button with a Free badge using `appearance: { "widthMode": "fixed", "width": 72, "heightMode": "fixed", "height": 24 }` at creation. Effective Fill and explicit Fixed without a dimension are invalid for Free layers, including when inherited from a shared style.

Use full `design_inspect` before replacing layout. Copy its layout value and preserve placement and all other authored fields on layers you aren't editing. Use the returned opaque layout revision. Resize a Free layer with one `design_apply` batch containing the unchanged layout with its revision and the layer's appearance change with its appearance revision. This advances both revisions, so an earlier layout edit can no longer be undone. Undo preserves unrelated edits and reports a conflict if the restored placement would be invalid under newer sizing or styles.

To attach an image through MCP, hash the original file with SHA-256 and call `create_upload` with the Design's `artifactId`, the hash as `sha256`, and a path of the form `design/assets/<lowercase-sha256>.png` (or `.jpg` / `.webp`). PUT the unchanged bytes to the returned URL. Set `image` in `appearance.<id>` to that exact path and pass `uploads: { "<path>": "<uploadId>" }` with the same `design_apply` request. Use the same request ID when retrying an unchanged commit. Images in the current version can be reused by path without uploading. Image replacement creates a new reference, while fixed versions and conditional Undo retain access to the original bytes under the artifact's ACL. The server validates image structure, MIME type, dimensions and the upload's SHA-256. A validation error leaves the current version intact. The original bytes are stored. Preview the image to confirm the browser can decode and display it.

Use **Retry save** beside the image field after a retryable error. To replace the upload while preserving the rest of the draft, use **Choose another image**. Cancelling the picker retains the pending upload. In MCP, retry the unchanged command with the same request ID and upload ID. To replace the failed upload, use the new path and upload ID in the batch and submit it with a new request ID.

Saved legacy inline images and existing references are carried forward without migration or rewriting. If the Canvas cannot display an existing image, it shows an unavailable state. Editors can open the selected image’s upload controls to replace it, and fixed-version viewers see the diagnosis.

In the same batch, include `element.<id>` with `revision: null` and the text value for every new element. For a removed element, send its current revision and `value: null`. To edit text alone, send the element field with the revision from `native.elements[id]`. Layout edits share a revision, and each element's text has its own revision. A canvas supports up to 12 pages, 12 Artboards plus 48 HTML Artboards, and 96 active elements. Each HTML Artboard file may be up to 128 KiB, and a Design's distinct HTML files may total 256 KiB. HTML is stored once per distinct file at `design/artboards/<sha256>.html`, and `native.html` maps each Artboard `src` to `{file, bytes}`. Designs created before this keep their HTML inline under the earlier 48 KiB and 96 KiB limits. The source retains up to 256 element IDs, including removed elements.

In the viewer, select a canvas element to edit it in Properties or choose **Comment on element**. Clicking a comment's quote reselects its element, including after it moves to a different artboard. In MCP, call `design_inspect` with `includeComments: true` and omit `version` to read the latest snapshot and open threads. Match the thread's `anchor.elementId` to the saved layer. For an ordinary layer, use the revision from `native.elements`. For a projected layer, use the scoped Artboard’s `resolvedElements` and its provenance to address the instance and Main node with `setOverride`. The quote keeps the original text even when the target is removed.

Open views following Current update in place, keeping text and comment drafts on their original base. The Updated notice stays visible while a menu, dialog or comment editor is open. A pinned view or comparison keeps its version numbers. If an artboard exists on only one side of a comparison, the other side shows that it is absent.

Browser sessions and agent credentials use the same Artifact ACL and version service. The generated HTML, typed source, shared mark and renderer identifier live in the same immutable version manifest. Full-version Restore reuses the target's rendered files and resets the baseline for in-flight property edits. On a native canvas it keeps the restored elements and records any IDs introduced later as removed, so old comments cannot attach to unrelated elements. Conditional Undo checks affected fields and any dependencies recorded by the edit.

The history limit counts all 256 used element IDs, including those left behind by Restore. An edit that would exceed it returns `bad_request` with `details.reason: "design_element_history_full"`; existing elements can still be edited or removed. Server-generated Design files have a 256 KiB combined budget to account for HTML escaping. Ordinary inline publishing keeps its 128 KiB limit.

## Verification

```sh
pnpm --filter @oa/server build
pnpm --filter @oa/server typecheck
pnpm --filter @oa/dashboard typecheck
pnpm --filter @oa/dashboard test
pnpm --dir apps/server exec vitest run test/design.test.ts test/route-policy.test.ts test/mcp.tools.test.ts test/artifacts.api.test.ts test/skill.test.ts test/content-host.test.ts test/content-host.sandbox.test.ts
pnpm --dir apps/server exec vitest run -c vitest.authz.config.ts test/authz.surface-matrix.test.ts
pnpm --filter @oa/dashboard test:e2e:real 'design(-[^/]+)?\.spec\.ts$'
```

The Playwright flows use the real dashboard, Worker, local D1 and R2, and a PAT-authenticated MCP client over HTTP. The sample flow covers isolated boards, independent property edits from a common base, deduplication, conditional undo, a retained and rebased conflict draft, pinned asset bytes, and comparison at 390 px. The authoring flow builds desktop and mobile settings layouts entirely through Canvas controls, saves a raster image, and checks that a later MCP edit changes only the mobile action. It reopens the current and fixed versions and checks a retained conflict draft and conditional undo. The separate handoff flow checks structural changes from MCP, human edits and anchored comments, live updates in another tab, version ACLs and a comparison that stays pinned after a commit. The server tests exercise concurrent requests, atomic rejection of a multi-field batch, author isolation, direct write permissions, and whole-version restore.

Use the same integrated source for both browser projects, Workerd API and upload checks, and the released migration guard. The browser selection includes the [workspace journey](../apps/dashboard/e2e/real/design-workspace.spec.ts), [linked editing](../apps/dashboard/e2e/real/design-linked-components.spec.ts), [measured editing](../apps/dashboard/e2e/real/design-remaining-editing.spec.ts), and [legacy Flow](../apps/dashboard/e2e/real/design-legacy-flow.spec.ts).

## Screenshots

[Desktop editing](design-collaboration-assets/desktop.png) ·
[Edit Main](design-collaboration-assets/components.png) ·
[Phone review](design-collaboration-assets/mobile.png)

See the [capture notes](design-collaboration-assets/README.md) for the source revision.

## Scope

The versioned source is typed Design JSON, with generated standalone and index HTML. Deferred features include HTML-native authoring, Design/Code editing, Present and slide navigation, coordinate-based comment pins, general image-viewer zoom and pan, and phone editing. Line and arrow tools, vector paths and export, Grid authoring, rotation, opacity, stroke, shadow, blur and single-shape export are also deferred. Flow and Free cover the current placement model. Full layout constraints and MCP preflight and receipt discovery remain outside this release.

## Storage and compatibility

### Commit recovery

A publish whose D1 reply is lost checks the primary for the exact manifest written by that attempt. A matching version is usable immediately. If the primary cannot confirm the outcome, the error remains retryable and the attempt's R2 files are retained. Files from a confirmed rollback are cleaned up. An unresolved attempt that never committed can leave unreferenced R2 files until the artifact is purged. An abandoned creation may require storage maintenance.

### Staged upload lifecycle

Migration 0068 adds the bounded upload lifecycle. Admission charges outstanding reservations against byte and count limits. A checksummed PUT prepares immutable durable bytes before acknowledging success. Publish consumes the upload in the same D1 transaction as the version and receipt. Expiry and publish are mutually exclusive, and a consumed upload remains readable through its committed manifest. Recovery reclaims abandoned staging through fenced cleanup. Hosted delayed-stream fencing and the Workers 10 ms CPU gate require hosted verification.

### Server and content worker compatibility

Migration 0088 (`0088_design_native.sql`) adds native Design flags to artifacts and versions. Design-aware workers report `design` and serve the generated preview while retaining `design/project.json` as the typed version entry. Run the forward migration before starting that worker pair.

After the first Design write, rolling back either worker degrades Design availability. An older app can list the artifact as HTML, and an older content worker can serve the typed JSON as the default view. Direct authorized preview files and fixed version bytes remain available. D1 rejects old generic writes and restores to a Design atomically, including their version bump. Existing metadata settings still obey the same access rules.

Roll forward with both Design-aware workers to restore full behavior. Already cached responses can follow their normal cache lifetime, up to five minutes for signed responses. An artifact indexed by old code can need reindexing on the forward version. Keep the database flags and version manifests during rollback and forward recovery. An experimental local Design migration history requires a fresh disposable fixture to validate this upgrade.
