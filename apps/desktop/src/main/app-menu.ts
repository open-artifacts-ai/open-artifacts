export function applicationMenu(mac: boolean, run: (action: string) => void) {
  const item = (label: string, action: string, accelerator?: string) => ({
    label,
    id: `oa-${action}`,
    accelerator,
    click: () => run(action),
  });
  const sep = { type: "separator" };
  const settings = item("Settings...", "settings", "CmdOrCtrl+,");
  const updates = item("Check for Updates...", "updates");
  const quit = item("Quit Open Artifacts", "quit", mac ? "Cmd+Q" : "Alt+F4");
  return [
    ...(mac
      ? [
          {
            label: "Open Artifacts",
            submenu: [
              { role: "about", label: "About Open Artifacts" },
              updates,
              sep,
              settings,
              sep,
              { role: "hide", label: "Hide Open Artifacts" },
              quit,
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        item("New Tab", "new-tab", "CmdOrCtrl+T"),
        item("New Doc", "new-doc", "CmdOrCtrl+N"),
        item("Quick Open...", "quick-open", "CmdOrCtrl+K"),
        sep,
        item(
          "Import Files from This Computer...",
          "import",
          "CmdOrCtrl+Shift+I",
        ),
        item("Export current page as PDF", "export"),
        item("Close Tab", "close", "CmdOrCtrl+W"),
        ...(mac ? [] : [sep, settings, quit]),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo", accelerator: mac ? "Cmd+Shift+Z" : "Ctrl+Y" },
        sep,
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
        item("Find in Page", "find", "CmdOrCtrl+F"),
      ],
    },
    {
      label: "View",
      submenu: [
        item("Reload Tab", "reload", "CmdOrCtrl+R"),
        item("Actual Size", "reset", "CmdOrCtrl+0"),
        item("Zoom In", "in", "CmdOrCtrl+Plus"),
        item("Zoom Out", "out", "CmdOrCtrl+-"),
        sep,
        item("Toggle Sidebar", "sidebar", "CmdOrCtrl+\\"),
        {
          role: "togglefullscreen",
          label: "Enter Full Screen",
          accelerator: mac ? "Ctrl+Cmd+F" : "F11",
        },
        sep,
        { ...item("Back", "back", mac ? "Cmd+[" : "Alt+Left"), enabled: false },
        {
          ...item("Forward", "forward", mac ? "Cmd+]" : "Alt+Right"),
          enabled: false,
        },
      ],
    },
    {
      label: "Folders",
      submenu: [
        item("Sync a Local Folder...", "pick-folder", "CmdOrCtrl+Shift+S"),
        item("Pause All Folder Sync", "toggle-pause"),
        sep,
        item(
          mac
            ? "Reveal Active Folder in Finder"
            : "Show Active Folder in Explorer",
          "reveal",
        ),
        item("View Skipped Files...", "skipped"),
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        item("Next Tab", "next", "Ctrl+Tab"),
        item("Previous Tab", "previous", "Ctrl+Shift+Tab"),
        // Register the accelerators without adding nine rows to Window.
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          ...item(
            n === 9 ? "Switch to Last Tab" : `Switch to Tab ${n}`,
            `tab-${n}`,
            `${mac ? "Cmd" : "Ctrl"}+${n}`,
          ),
          visible: false,
        })),
        sep,
        item("Presenter View", "presenter"),
        ...(mac ? [{ role: "front" }] : []),
      ],
    },
    {
      label: "Help",
      submenu: [
        item("Keyboard Shortcuts", "commands", "CmdOrCtrl+/"),
        item("Open Logs Folder", "logs"),
        ...(mac ? [] : [updates]),
        item("Report an Issue...", "issue"),
      ],
    },
  ];
}
