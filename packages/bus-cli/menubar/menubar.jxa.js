// Open Artifacts Bus — macOS menu-bar helper (AppKit via JXA, #3531).
// Runs as a child of `oa-bus daemon` (or `oa-bus menubar run`) communicating
// strictly over stdin/stdout NDJSON. Every Restore, Start replacement, and
// Start an agent action executes through the Node `oa-bus` code path.

const ns = globalThis.$;
const objc = globalThis.ObjC;

objc.import("AppKit");
objc.import("Foundation");
objc.import("stdlib");

const NO_GUI_EXIT = 78;

function drawLogoRep(scale) {
  const px = 18 * scale;
  const rep =
    ns.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null,
      px,
      px,
      8,
      4,
      true,
      false,
      ns.NSCalibratedRGBColorSpace,
      0,
      0,
    );
  rep.setSize(ns.NSMakeSize(18, 18));
  const gctx = ns.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  ns.NSGraphicsContext.saveGraphicsState;
  ns.NSGraphicsContext.setCurrentContext(gctx);
  gctx.shouldAntialias = true;

  // Exact Open Artifacts logo geometry (packages/ui/src/brand/favicon.svg,
  // 16x16 viewBox mapped with 1pt inset into 18x18 AppKit Y-up coordinates).
  const k = 2.5 * 0.5522847498;
  const pt = (x, y) => ns.NSMakePoint(x + 1, 17 - y);

  // Path 1: outer frame (full template alpha = 1.0)
  // M10 0 H2.5 A2.5 2.5 0 0 0 0 2.5 V10 l3 3 V3 h10 z
  // M6 16 h7.5 a2.5 2.5 0 0 0 2.5-2.5 V6 l-3-3 v10 H3 z
  const frame = ns.NSBezierPath.bezierPath;
  frame.moveToPoint(pt(10, 0));
  frame.lineToPoint(pt(2.5, 0));
  frame.curveToPointControlPoint1ControlPoint2(
    pt(0, 2.5),
    pt(2.5 - k, 0),
    pt(0, 2.5 - k),
  );
  frame.lineToPoint(pt(0, 10));
  frame.lineToPoint(pt(3, 13));
  frame.lineToPoint(pt(3, 3));
  frame.lineToPoint(pt(13, 3));
  frame.closePath;

  frame.moveToPoint(pt(6, 16));
  frame.lineToPoint(pt(13.5, 16));
  frame.curveToPointControlPoint1ControlPoint2(
    pt(16, 13.5),
    pt(13.5 + k, 16),
    pt(16, 13.5 + k),
  );
  frame.lineToPoint(pt(16, 6));
  frame.lineToPoint(pt(13, 3));
  frame.lineToPoint(pt(13, 13));
  frame.lineToPoint(pt(3, 13));
  frame.closePath;

  ns.NSColor.colorWithCalibratedWhiteAlpha(0, 1.0).setFill;
  frame.fill;

  // Path 2: folded corners + center rounded square (template alpha = 0.55)
  // Matches the one-colour template icon in TG3tMBL4JfbsWSHf v4.
  const accent = ns.NSBezierPath.bezierPath;
  accent.moveToPoint(pt(10, 0));
  accent.lineToPoint(pt(13.5, 0));
  accent.curveToPointControlPoint1ControlPoint2(
    pt(16, 2.5),
    pt(13.5 + k, 0),
    pt(16, 2.5 - k),
  );
  accent.lineToPoint(pt(16, 6));
  accent.closePath;

  accent.moveToPoint(pt(0, 10));
  accent.lineToPoint(pt(0, 13.5));
  accent.curveToPointControlPoint1ControlPoint2(
    pt(2.5, 16),
    pt(0, 13.5 + k),
    pt(2.5 - k, 16),
  );
  accent.lineToPoint(pt(6, 16));
  accent.closePath;

  accent.appendBezierPathWithRoundedRectXRadiusYRadius(
    ns.NSMakeRect(6, 6, 6, 6),
    1.0,
    1.0,
  );

  ns.NSColor.colorWithCalibratedWhiteAlpha(0, 0.55).setFill;
  accent.fill;

  ns.NSGraphicsContext.restoreGraphicsState;
  return rep;
}

function createLogoImage() {
  const img = ns.NSImage.alloc.initWithSize(ns.NSMakeSize(18, 18));
  img.addRepresentation(drawLogoRep(1));
  img.addRepresentation(drawLogoRep(2));
  img.addRepresentation(drawLogoRep(3));
  img.setTemplate(true);
  img.setAccessibilityDescription(ns("Open Artifacts bus"));
  return img;
}

/** Minimal Edit menu so Cmd+C/V/X/A/Z work inside NSTextField on accessory apps. */
function installEditMenu(app) {
  const mainMenu = ns.NSMenu.alloc.init;
  const editItem = ns.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
    ns("Edit"),
    null,
    ns(""),
  );
  const editMenu = ns.NSMenu.alloc.initWithTitle(ns("Edit"));
  const entries = [
    ["Undo", "undo:", "z"],
    ["Redo", "redo:", "Z"],
    null,
    ["Cut", "cut:", "x"],
    ["Copy", "copy:", "c"],
    ["Paste", "paste:", "v"],
    ["Select All", "selectAll:", "a"],
  ];
  for (const e of entries) {
    if (!e) {
      editMenu.addItem(ns.NSMenuItem.separatorItem);
      continue;
    }
    editMenu.addItemWithTitleActionKeyEquivalent(ns(e[0]), e[1], ns(e[2]));
  }
  editItem.setSubmenu(editMenu);
  mainMenu.addItem(editItem);
  app.setMainMenu(mainMenu);
}

function makeLabel(text, frame, opts) {
  const label = ns.NSTextField.alloc.initWithFrame(frame);
  label.setStringValue(ns(text));
  label.setBezeled(false);
  label.setDrawsBackground(false);
  label.setEditable(false);
  label.setSelectable(false);
  label.setLineBreakMode(opts?.lineBreak || ns.NSLineBreakByWordWrapping);
  if (opts?.bold) {
    label.setFont(ns.NSFont.boldSystemFontOfSize(opts.size || 13));
  } else {
    label.setFont(ns.NSFont.systemFontOfSize(opts?.size || 13));
  }
  if (opts?.color) label.setTextColor(opts.color);
  return label;
}

function makeButton(title, frame, target, action, opts) {
  const btn = ns.NSButton.alloc.initWithFrame(frame);
  btn.setTitle(ns(title));
  btn.setBezelStyle(ns.NSBezelStyleRounded);
  btn.setTarget(target);
  btn.setAction(action);
  if (opts?.keyEquivalent) btn.setKeyEquivalent(ns(opts.keyEquivalent));
  if (opts?.tag !== undefined) btn.setTag(opts.tag);
  return btn;
}

globalThis.run = (argv) => {
  const tooltip =
    argv && argv.length > 0 && argv[0] ? String(argv[0]) : "Open Artifacts Bus";

  let app;
  let statusItem;
  try {
    app = ns.NSApplication.sharedApplication;
    app.setActivationPolicy(ns.NSApplicationActivationPolicyAccessory);
    installEditMenu(app);
    const bar = ns.NSStatusBar.systemStatusBar;
    statusItem = bar.statusItemWithLength(ns.NSVariableStatusItemLength);
    if (!statusItem || !statusItem.button) {
      ns.exit(NO_GUI_EXIT);
    }
  } catch {
    ns.exit(NO_GUI_EXIT);
  }

  const button = statusItem.button;
  button.setImage(createLogoImage());
  button.setImagePosition(ns.NSImageOnly);
  button.setToolTip(ns(tooltip));
  button.setAccessibilityLabel(ns("Open Artifacts bus"));

  const stdout = ns.NSFileHandle.fileHandleWithStandardOutput;
  const stdin = ns.NSFileHandle.fileHandleWithStandardInput;
  const commonModes = ns([ns.NSRunLoopCommonModes]);

  let seq = 0;
  const nextId = () => `r${++seq}`;

  function send(obj) {
    try {
      const line = `${JSON.stringify(obj)}\n`;
      const data = ns(line).dataUsingEncoding(ns.NSUTF8StringEncoding);
      stdout.writeData(data);
    } catch {
      app.terminate(null);
    }
  }

  let latestState = {
    ok: false,
    counts: "0 running · 0 to restore",
    running: 0,
    toRestore: 0,
    machine: "this Mac",
    defaultDir: "~",
    sessions: [],
  };

  let restoreWin = null;
  let restoreRowsUi = [];
  let restoreFeedback = null;
  let restoreSubmitBtn = null;
  let restoreLaterBtn = null;
  let pendingRestoreId = null;
  let pendingReplaceId = null;

  let startWin = null;
  let startNameField = null;
  let startAppPopup = null;
  let startDirField = null;
  let startMsgField = null;
  let startFeedback = null;
  let startSubmitBtn = null;
  let startCancelBtn = null;
  let pendingStartId = null;
  let pendingOpenRestoreId = null;
  let pendingOpenStartId = null;

  // Flipped NSView so rows inside the restore scroll view lay out top-to-bottom.
  objc.registerSubclass({
    name: "OABusFlippedView",
    superclass: "NSView",
    methods: {
      isFlipped: {
        types: ["bool", []],
        implementation: () => true,
      },
    },
  });

  const menu = ns.NSMenu.alloc.init;
  menu.setAutoenablesItems(false);

  const countsItem = ns.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
    ns(latestState.counts),
    null,
    ns(""),
  );
  countsItem.setEnabled(false);

  let controller;

  const restoreItem = ns.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
    ns("Restore agents"),
    "openRestore:",
    ns(""),
  );
  restoreItem.setEnabled(false);

  const startItem = ns.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
    ns("Start an agent"),
    "openStart:",
    ns(""),
  );
  startItem.setEnabled(false);

  const disableItem = ns.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
    ns("Turn off menu-bar icon"),
    "disableMenubar:",
    ns(""),
  );
  disableItem.setEnabled(true);

  menu.addItem(countsItem);
  menu.addItem(ns.NSMenuItem.separatorItem);
  menu.addItem(restoreItem);
  menu.addItem(startItem);
  menu.addItem(ns.NSMenuItem.separatorItem);
  menu.addItem(disableItem);

  function syncMenu() {
    countsItem.setTitle(ns(latestState.counts || "0 running · 0 to restore"));
    restoreItem.setEnabled(
      Boolean(latestState.ok && latestState.toRestore > 0),
    );
    startItem.setEnabled(Boolean(latestState.ok));
  }

  function showRestoreWindow() {
    if (restoreWin) {
      restoreWin.close;
      restoreWin = null;
    }
    const sessions = latestState.sessions || [];
    const width = 460;
    const rowHeight = 46;
    const visibleListHeight = Math.min(
      Math.max(sessions.length * rowHeight, 56),
      276,
    );
    const height = 162 + visibleListHeight;

    const styleMask =
      ns.NSWindowStyleMaskTitled |
      ns.NSWindowStyleMaskClosable |
      ns.NSWindowStyleMaskUtilityWindow;
    const win = ns.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
      ns.NSMakeRect(0, 0, width, height),
      styleMask,
      ns.NSBackingStoreBuffered,
      false,
    );
    win.setTitle(ns("Restore agents"));
    win.setReleasedWhenClosed(false);
    win.center;

    const content = win.contentView;
    const pad = 20;
    const innerW = width - pad * 2;

    const title = makeLabel(
      `Choose sessions to reopen on ${latestState.machine || "this Mac"}`,
      ns.NSMakeRect(pad, height - 42, innerW, 22),
      { bold: true, size: 14, color: ns.NSColor.labelColor },
    );
    content.addSubview(title);

    const sub = makeLabel(
      latestState.counts,
      ns.NSMakeRect(pad, height - 62, innerW, 18),
      { size: 12, color: ns.NSColor.secondaryLabelColor },
    );
    content.addSubview(sub);

    const scrollY = 82;
    const scroll = ns.NSScrollView.alloc.initWithFrame(
      ns.NSMakeRect(pad, scrollY, innerW, visibleListHeight),
    );
    scroll.setHasVerticalScroller(
      sessions.length * rowHeight > visibleListHeight,
    );
    scroll.setBorderType(ns.NSBezelBorder);
    scroll.setDrawsBackground(true);

    const docH = Math.max(sessions.length * rowHeight, visibleListHeight - 2);
    const docView = ns.OABusFlippedView.alloc.initWithFrame(
      ns.NSMakeRect(0, 0, innerW - 2, docH),
    );

    restoreRowsUi = [];
    if (sessions.length === 0) {
      const empty = makeLabel(
        "No saved sessions to restore.",
        ns.NSMakeRect(12, 16, innerW - 28, 22),
        { size: 13, color: ns.NSColor.secondaryLabelColor },
      );
      docView.addSubview(empty);
    } else {
      sessions.forEach((s, idx) => {
        const y = idx * rowHeight;
        if (s.available) {
          const cb = ns.NSButton.alloc.initWithFrame(
            ns.NSMakeRect(10, y + 5, innerW - 26, 20),
          );
          cb.setButtonType(ns.NSButtonTypeSwitch);
          cb.setTitle(ns(`${s.name} · ${s.appLabel}`));
          cb.setState(ns.NSControlStateValueOn);
          cb.setFont(ns.NSFont.systemFontOfSize(13));
          docView.addSubview(cb);

          const dirLbl = makeLabel(
            s.displayDir,
            ns.NSMakeRect(30, y + 24, innerW - 46, 16),
            {
              size: 11,
              color: ns.NSColor.secondaryLabelColor,
              lineBreak: ns.NSLineBreakByTruncatingMiddle,
            },
          );
          docView.addSubview(dirLbl);
          restoreRowsUi.push({ session: s, checkbox: cb, replaceBtn: null });
        } else {
          const btnW = 136;
          const lbl = makeLabel(
            `${s.name} · ${s.appLabel} · Saved session unavailable`,
            ns.NSMakeRect(10, y + 5, innerW - btnW - 26, 18),
            {
              size: 12,
              color: ns.NSColor.labelColor,
              lineBreak: ns.NSLineBreakByTruncatingTail,
            },
          );
          docView.addSubview(lbl);

          const dirLbl = makeLabel(
            s.displayDir,
            ns.NSMakeRect(10, y + 24, innerW - btnW - 26, 16),
            {
              size: 11,
              color: ns.NSColor.secondaryLabelColor,
              lineBreak: ns.NSLineBreakByTruncatingMiddle,
            },
          );
          docView.addSubview(dirLbl);

          const repBtn = makeButton(
            "Start replacement",
            ns.NSMakeRect(innerW - btnW - 10, y + 9, btnW, 26),
            controller,
            "onReplaceRow:",
            { tag: idx },
          );
          docView.addSubview(repBtn);
          restoreRowsUi.push({
            session: s,
            checkbox: null,
            replaceBtn: repBtn,
          });
        }
      });
    }

    scroll.setDocumentView(docView);
    content.addSubview(scroll);

    restoreFeedback = makeLabel("", ns.NSMakeRect(pad, 48, innerW, 28), {
      size: 11.5,
      color: ns.NSColor.secondaryLabelColor,
    });
    content.addSubview(restoreFeedback);

    restoreSubmitBtn = makeButton(
      "Restore selected",
      ns.NSMakeRect(width - pad - 136, 14, 136, 28),
      controller,
      "onRestoreSubmit:",
      { keyEquivalent: "\r" },
    );
    const hasCheckboxes = restoreRowsUi.some((r) => r.checkbox !== null);
    restoreSubmitBtn.setEnabled(hasCheckboxes);
    content.addSubview(restoreSubmitBtn);

    restoreLaterBtn = makeButton(
      "Later",
      ns.NSMakeRect(width - pad - 136 - 88, 14, 80, 28),
      controller,
      "onRestoreLater:",
      { keyEquivalent: "\x1b" },
    );
    content.addSubview(restoreLaterBtn);

    restoreWin = win;
    app.activateIgnoringOtherApps(true);
    win.makeKeyAndOrderFront(null);
  }

  function showStartWindow() {
    if (startWin?.isVisible) {
      app.activateIgnoringOtherApps(true);
      startWin.makeKeyAndOrderFront(null);
      if (startNameField) startWin.makeFirstResponder(startNameField);
      return;
    }
    if (startWin) {
      startWin.close;
      startWin = null;
    }

    const width = 440;
    const height = 356;
    const styleMask =
      ns.NSWindowStyleMaskTitled |
      ns.NSWindowStyleMaskClosable |
      ns.NSWindowStyleMaskUtilityWindow;
    const win = ns.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
      ns.NSMakeRect(0, 0, width, height),
      styleMask,
      ns.NSBackingStoreBuffered,
      false,
    );
    win.setTitle(ns("Start an agent"));
    win.setReleasedWhenClosed(false);
    win.center;

    const content = win.contentView;
    const pad = 20;
    const innerW = width - pad * 2;

    content.addSubview(
      makeLabel(
        `Start on ${latestState.machine || "this Mac"}`,
        ns.NSMakeRect(pad, height - 42, innerW, 22),
        { bold: true, size: 14, color: ns.NSColor.labelColor },
      ),
    );

    // Role name
    content.addSubview(
      makeLabel("Role name", ns.NSMakeRect(pad, height - 72, innerW, 18), {
        size: 12,
        color: ns.NSColor.labelColor,
      }),
    );
    startNameField = ns.NSTextField.alloc.initWithFrame(
      ns.NSMakeRect(pad, height - 98, innerW, 24),
    );
    startNameField.setPlaceholderString(ns("OA Search"));
    content.addSubview(startNameField);

    // App
    content.addSubview(
      makeLabel("App", ns.NSMakeRect(pad, height - 128, innerW, 18), {
        size: 12,
        color: ns.NSColor.labelColor,
      }),
    );
    startAppPopup = ns.NSPopUpButton.alloc.initWithFramePullsDown(
      ns.NSMakeRect(pad, height - 156, innerW, 26),
      false,
    );
    startAppPopup.addItemWithTitle(ns("Claude Code"));
    startAppPopup.addItemWithTitle(ns("Codex"));
    startAppPopup.addItemWithTitle(ns("Pi"));
    content.addSubview(startAppPopup);

    // Project folder + Choose…
    content.addSubview(
      makeLabel(
        "Project folder",
        ns.NSMakeRect(pad, height - 186, innerW, 18),
        {
          size: 12,
          color: ns.NSColor.labelColor,
        },
      ),
    );
    const chooseW = 86;
    startDirField = ns.NSTextField.alloc.initWithFrame(
      ns.NSMakeRect(pad, height - 212, innerW - chooseW - 8, 24),
    );
    startDirField.setStringValue(ns(latestState.defaultDir || "~"));
    content.addSubview(startDirField);

    const chooseBtn = makeButton(
      "Choose…",
      ns.NSMakeRect(width - pad - chooseW, height - 214, chooseW, 28),
      controller,
      "onChooseFolder:",
    );
    content.addSubview(chooseBtn);

    // First message
    content.addSubview(
      makeLabel("First message", ns.NSMakeRect(pad, height - 242, innerW, 18), {
        size: 12,
        color: ns.NSColor.labelColor,
      }),
    );
    startMsgField = ns.NSTextField.alloc.initWithFrame(
      ns.NSMakeRect(pad, height - 268, innerW, 24),
    );
    startMsgField.setPlaceholderString(ns("What should this agent work on?"));
    content.addSubview(startMsgField);

    // Tab order
    startNameField.setNextKeyView(startAppPopup);
    startAppPopup.setNextKeyView(startDirField);
    startDirField.setNextKeyView(startMsgField);
    startMsgField.setNextKeyView(startNameField);

    startFeedback = makeLabel("", ns.NSMakeRect(pad, 46, innerW, 28), {
      size: 11.5,
      color: ns.NSColor.systemRedColor,
    });
    content.addSubview(startFeedback);

    startSubmitBtn = makeButton(
      "Start agent",
      ns.NSMakeRect(width - pad - 110, 14, 110, 28),
      controller,
      "onStartSubmit:",
      { keyEquivalent: "\r" },
    );
    content.addSubview(startSubmitBtn);

    startCancelBtn = makeButton(
      "Cancel",
      ns.NSMakeRect(width - pad - 110 - 88, 14, 80, 28),
      controller,
      "onStartCancel:",
      { keyEquivalent: "\x1b" },
    );
    content.addSubview(startCancelBtn);

    startWin = win;
    app.activateIgnoringOtherApps(true);
    win.makeKeyAndOrderFront(null);
    win.makeFirstResponder(startNameField);
  }

  function handleIncoming(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "quit") {
      app.terminate(null);
      return;
    }
    if (msg.type === "state") {
      latestState = msg;
      syncMenu();
      if (pendingOpenRestoreId && msg.id === pendingOpenRestoreId) {
        pendingOpenRestoreId = null;
        if (latestState.ok && latestState.toRestore > 0) showRestoreWindow();
      }
      if (pendingOpenStartId && msg.id === pendingOpenStartId) {
        pendingOpenStartId = null;
        if (latestState.ok) showStartWindow();
      }
      return;
    }
    if (msg.type === "restore_result" && msg.id === pendingRestoreId) {
      pendingRestoreId = null;
      if (restoreSubmitBtn) restoreSubmitBtn.setEnabled(true);
      if (restoreLaterBtn) restoreLaterBtn.setEnabled(true);
      if (msg.ok) {
        if (restoreWin) {
          restoreWin.close;
          restoreWin = null;
        }
      } else if (restoreFeedback) {
        restoreFeedback.setTextColor(ns.NSColor.systemRedColor);
        restoreFeedback.setStringValue(
          ns(msg.error || "Could not restore selected sessions."),
        );
      }
      return;
    }
    if (msg.type === "replace_result" && msg.id === pendingReplaceId) {
      pendingReplaceId = null;
      const row = restoreRowsUi.find((r) => r.session.ref === msg.ref);
      if (msg.ok) {
        if (row?.replaceBtn) {
          row.replaceBtn.setTitle(ns("Started"));
          row.replaceBtn.setEnabled(false);
        }
        if (restoreFeedback) {
          restoreFeedback.setTextColor(ns.NSColor.secondaryLabelColor);
          restoreFeedback.setStringValue(
            ns(msg.message || "Replacement started."),
          );
        }
      } else {
        if (row?.replaceBtn) row.replaceBtn.setEnabled(true);
        if (restoreFeedback) {
          restoreFeedback.setTextColor(ns.NSColor.systemRedColor);
          restoreFeedback.setStringValue(
            ns(msg.error || "Could not start replacement."),
          );
        }
      }
      return;
    }
    if (msg.type === "start_result" && msg.id === pendingStartId) {
      pendingStartId = null;
      if (startSubmitBtn) startSubmitBtn.setEnabled(true);
      if (startCancelBtn) startCancelBtn.setEnabled(true);
      if (msg.ok) {
        if (startWin) {
          startWin.close;
          startWin = null;
        }
      } else if (startFeedback) {
        startFeedback.setTextColor(ns.NSColor.systemRedColor);
        startFeedback.setStringValue(ns(msg.error || "Could not start agent."));
        if (startWin) {
          if (msg.reason === "role_exists" || msg.reason === "bad_role") {
            startWin.makeFirstResponder(startNameField);
          } else if (msg.reason === "not_dir") {
            startWin.makeFirstResponder(startDirField);
          }
        }
      }
    }
  }

  let stdinBuf = "";
  objc.registerSubclass({
    name: "OABusMenubarController",
    superclass: "NSObject",
    protocols: ["NSMenuDelegate"],
    methods: {
      "menuWillOpen:": {
        types: ["void", ["id"]],
        implementation: () => {
          send({ type: "refresh", id: nextId() });
        },
      },
      "openRestore:": {
        types: ["void", ["id"]],
        implementation: () => {
          const id = nextId();
          pendingOpenRestoreId = id;
          send({ type: "refresh", id });
        },
      },
      "openStart:": {
        types: ["void", ["id"]],
        implementation: () => {
          const id = nextId();
          pendingOpenStartId = id;
          send({ type: "refresh", id });
        },
      },
      "disableMenubar:": {
        types: ["void", ["id"]],
        implementation: () => {
          send({ type: "disable", id: nextId() });
        },
      },
      "onRestoreSubmit:": {
        types: ["void", ["id"]],
        implementation: () => {
          const refs = restoreRowsUi
            .filter(
              (r) =>
                r.checkbox && r.checkbox.state === ns.NSControlStateValueOn,
            )
            .map((r) => r.session.ref);
          if (refs.length === 0) {
            if (restoreFeedback) {
              restoreFeedback.setTextColor(ns.NSColor.systemRedColor);
              restoreFeedback.setStringValue(
                ns("Choose at least one saved session."),
              );
            }
            return;
          }
          const id = nextId();
          pendingRestoreId = id;
          if (restoreSubmitBtn) restoreSubmitBtn.setEnabled(false);
          if (restoreLaterBtn) restoreLaterBtn.setEnabled(false);
          if (restoreFeedback) {
            restoreFeedback.setTextColor(ns.NSColor.secondaryLabelColor);
            restoreFeedback.setStringValue(ns("Opening tabs…"));
          }
          send({ type: "restore", id, refs });
        },
      },
      "onRestoreLater:": {
        types: ["void", ["id"]],
        implementation: () => {
          if (restoreWin) {
            restoreWin.close;
            restoreWin = null;
          }
        },
      },
      "onReplaceRow:": {
        types: ["void", ["id"]],
        implementation: (sender) => {
          const idx = sender.tag;
          const row = restoreRowsUi[idx];
          if (!row) return;
          const id = nextId();
          pendingReplaceId = id;
          if (row.replaceBtn) row.replaceBtn.setEnabled(false);
          if (restoreFeedback) {
            restoreFeedback.setTextColor(ns.NSColor.secondaryLabelColor);
            restoreFeedback.setStringValue(
              ns(`Starting replacement for ${row.session.name}…`),
            );
          }
          send({ type: "replace", id, ref: row.session.ref });
        },
      },
      "onChooseFolder:": {
        types: ["void", ["id"]],
        implementation: () => {
          const panel = ns.NSOpenPanel.openPanel;
          panel.setCanChooseFiles(false);
          panel.setCanChooseDirectories(true);
          panel.setAllowsMultipleSelection(false);
          panel.setPrompt(ns("Choose"));
          if (startDirField) {
            const cur = startDirField.stringValue.stringByExpandingTildeInPath;
            if (ns.NSFileManager.defaultManager.fileExistsAtPath(cur)) {
              panel.setDirectoryURL(ns.NSURL.fileURLWithPath(cur));
            }
          }
          if (panel.runModal === ns.NSModalResponseOK) {
            const url = panel.URL;
            if (url && startDirField) {
              startDirField.setStringValue(url.path);
            }
          }
        },
      },
      "onStartSubmit:": {
        types: ["void", ["id"]],
        implementation: () => {
          const name = objc.unwrap(startNameField.stringValue);
          const appChoice = objc.unwrap(startAppPopup.titleOfSelectedItem);
          const dir = objc.unwrap(startDirField.stringValue);
          const message = objc.unwrap(startMsgField.stringValue);
          const id = nextId();
          pendingStartId = id;
          if (startSubmitBtn) startSubmitBtn.setEnabled(false);
          if (startCancelBtn) startCancelBtn.setEnabled(false);
          if (startFeedback) {
            startFeedback.setTextColor(ns.NSColor.secondaryLabelColor);
            startFeedback.setStringValue(ns("Starting agent…"));
          }
          send({ type: "start", id, name, app: appChoice, dir, message });
        },
      },
      "onStartCancel:": {
        types: ["void", ["id"]],
        implementation: () => {
          if (startWin) {
            startWin.close;
            startWin = null;
          }
        },
      },
      "onStdinData:": {
        types: ["void", ["id"]],
        implementation: (note) => {
          const data = note.userInfo.objectForKey(
            ns.NSFileHandleNotificationDataItem,
          );
          if (!data || data.length === 0) {
            app.terminate(null);
            return;
          }
          const chunk = objc.unwrap(
            ns.NSString.alloc.initWithDataEncoding(
              data,
              ns.NSUTF8StringEncoding,
            ),
          );
          stdinBuf += chunk;
          let nl = stdinBuf.indexOf("\n");
          while (nl !== -1) {
            const line = stdinBuf.slice(0, nl).trim();
            stdinBuf = stdinBuf.slice(nl + 1);
            if (line.length > 0) {
              try {
                handleIncoming(JSON.parse(line));
              } catch {}
            }
            nl = stdinBuf.indexOf("\n");
          }
          stdin.readInBackgroundAndNotifyForModes(commonModes);
        },
      },
    },
  });

  controller = ns.OABusMenubarController.alloc.init;
  menu.setDelegate(controller);
  restoreItem.setTarget(controller);
  startItem.setTarget(controller);
  disableItem.setTarget(controller);
  statusItem.setMenu(menu);

  ns.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
    controller,
    "onStdinData:",
    ns.NSFileHandleReadCompletionNotification,
    stdin,
  );
  stdin.readInBackgroundAndNotifyForModes(commonModes);

  send({ type: "ready" });
  app.run;
};
