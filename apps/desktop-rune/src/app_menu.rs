//! The application menu (`app-menu.ts`), limited to the actions this shell has.

use rune::{MenuItem, Shortcut, Tx};

use crate::state::{AppState, DesktopScreen, SettingsSection};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MenuAction {
    NewTab,
    QuickOpen,
    CloseTab,
    Settings,
    Quit,
    Find,
    Reload,
    Back,
    Forward,
    Presenter,
    ShowLogs,
    CheckUpdates,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AppMenuEntry {
    pub menu: &'static str,
    pub id: &'static str,
    pub label: &'static str,
    pub accelerator: Option<&'static str>,
    pub action: MenuAction,
}

pub fn app_menu_model(mac: bool) -> Vec<AppMenuEntry> {
    let item = |menu, id, label, accelerator, action| AppMenuEntry {
        menu,
        id,
        label,
        accelerator,
        action,
    };
    use MenuAction as A;
    vec![
        item("File", "file-new-tab", "New Tab", Some("mod+t"), A::NewTab),
        item(
            "File",
            "file-quick-open",
            "Quick Open…",
            Some("mod+k"),
            A::QuickOpen,
        ),
        item(
            "File",
            "file-close-tab",
            "Close Tab",
            Some("mod+w"),
            A::CloseTab,
        ),
        item(
            "File",
            "app-settings",
            "Settings…",
            Some("mod+,"),
            A::Settings,
        ),
        item(
            "File",
            "file-quit",
            "Quit Open Artifacts",
            Some("mod+q"),
            A::Quit,
        ),
        item("Edit", "edit-find", "Find in Page…", Some("mod+f"), A::Find),
        item(
            "View",
            "view-reload",
            "Reload Tab",
            Some("mod+r"),
            A::Reload,
        ),
        item("View", "view-back", "Back", Some("mod+["), A::Back),
        item("View", "view-forward", "Forward", Some("mod+]"), A::Forward),
        item(
            "Window",
            "presenter",
            "Presenter View",
            Some("mod+shift+p"),
            A::Presenter,
        ),
        item("Help", "help-logs", "Open Logs Folder", None, A::ShowLogs),
        item(
            "Help",
            "help-updates",
            if mac {
                "Updates…"
            } else {
                "Check for Updates…"
            },
            None,
            A::CheckUpdates,
        ),
    ]
}

pub fn run_menu_action(s: &mut AppState, action: MenuAction, tx: &mut Tx) {
    let window = tx.window_key();
    match action {
        MenuAction::NewTab => s.new_tab(window),
        MenuAction::QuickOpen => s.open_quick_open(),
        MenuAction::CloseTab => s.close_in_window(window),
        MenuAction::Settings => open_settings(s, SettingsSection::Instances),
        MenuAction::Quit => crate::desktop::request_quit(s, tx),
        MenuAction::Find => {
            s.find_window = window.map(str::to_owned);
            s.toggle_find_bar();
            if s.find_open {
                tx.focus("find-bar-input", false);
            }
        }
        MenuAction::Reload => s.reload_tab(window),
        MenuAction::Back => s.navigate_history(window, false),
        MenuAction::Forward => s.navigate_history(window, true),
        MenuAction::Presenter => {
            if !AppState::is_secondary_window(window) {
                s.request_presenter();
            }
        }
        MenuAction::ShowLogs => s.show_logs(tx),
        MenuAction::CheckUpdates => {
            open_settings(s, SettingsSection::Updates);
            s.check_for_updates();
        }
    }
}

pub fn open_settings(s: &mut AppState, section: SettingsSection) {
    s.end_workspace_switch();
    s.dismiss_all_overlays();
    s.screen = DesktopScreen::Settings;
    s.settings_section = section;
}

pub fn native_menu_items() -> Vec<MenuItem<AppState>> {
    app_menu_model(cfg!(target_os = "macos"))
        .into_iter()
        .map(|entry| {
            let action = entry.action;
            let item = MenuItem::with_action(entry.label, move |s: &mut AppState, tx: &mut Tx| {
                run_menu_action(s, action, tx);
            })
            .id(entry.id)
            .menu(entry.menu);
            match entry.accelerator.and_then(|a| a.parse::<Shortcut>().ok()) {
                Some(shortcut) => item.key_equivalent(shortcut),
                None => item,
            }
        })
        .collect()
}
