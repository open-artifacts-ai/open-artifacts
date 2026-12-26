//! Root view composition for Open Artifacts Desktop (Rune).

pub mod folders_ui;
pub mod instances_ui;
pub mod memory_ui;
pub mod overlays;
pub mod settings_tabs;
pub mod switch_ui;
pub mod titlebar;
pub mod workspace_pane;

use rune::{Cx, El, col};

use crate::state::{AppState, DesktopScreen};
use crate::theme::StudioTheme;
use crate::webview::PresenterWindowSpec;

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    let dark = s.is_dark(cx.system_dark());
    let t = StudioTheme::resolve(dark);
    let wk = cx.window_key();
    let is_secondary = AppState::is_secondary_window(wk);

    // The presenter window is the document and nothing else.
    if wk == Some(PresenterWindowSpec::KEY) {
        let mut root = col().key("oa-presenter").w_full().h_full().fill(t.bg);
        if s.webview_visible_for_window(wk) {
            root = root.native_view(&s.presenter_webview.native_view);
        }
        return root;
    }

    if !is_secondary {
        match s.screen {
            DesktopScreen::SignIn if s.showing_switch_card() => {
                return switch_ui::switch_screen(
                    s,
                    cx.window_width() <= 640.0,
                    cx.system_dark(),
                    &t,
                );
            }
            DesktopScreen::SignIn => return overlays::signin_screen(s, &t),
            DesktopScreen::Onboarding => return overlays::onboarding_screen(s, &t),
            DesktopScreen::MemoryImport => {
                return memory_ui::memory_import_screen(s, cx.window_width() <= 640.0, &t);
            }
            DesktopScreen::TrayPreview => return overlays::tray_popover_screen(s, &t),
            DesktopScreen::Workspace | DesktopScreen::Settings => {}
        }
    }

    let main_area = if !is_secondary && s.screen == DesktopScreen::Settings {
        instances_ui::settings_view(s, cx.window_width() <= 640.0, &t)
    } else {
        workspace_pane::workspace_pane_view(s, cx, &t)
    };

    let mut root = col()
        .key("oa-desktop-root")
        .w_full()
        .h_full()
        .fill(t.chrome)
        .child(titlebar::titlebar_view(s, cx, &t))
        .child(main_area);

    if !is_secondary {
        if s.instance_menu_open {
            root = root.child(instances_ui::instance_switcher_popover(s, &t));
        }
        if s.overflow_open {
            root = root.child(overlays::tab_overflow_popover(s, cx, &t));
        }
        if s.helper_open {
            root = root.child(overlays::helper_popover(s, &t));
        }
        if s.find_open && s.screen == DesktopScreen::Workspace {
            root = root.child(overlays::find_bar_overlay(s, cx.window_width(), &t));
        }
        if s.update_open
            && let Some(card) = overlays::update_card(s, cx.window_width(), &t)
        {
            root = root.child(card);
        }
        if s.quick_open {
            root = root.child(overlays::quick_open_modal(s, cx, &t));
        }
        if let Some(dialog_mode) = &s.instance_dialog {
            root = root.child(instances_ui::instance_dialog_modal(s, dialog_mode, &t));
        }
    }

    if !is_secondary
        && s.screen == DesktopScreen::Settings
        && let Some(dialog) = folders_ui::stop_syncing_dialog(s, &t)
    {
        root = root.child(dialog);
    }

    if let Some((kind, ref dirty)) = s.quit_prompt {
        root = root.child(overlays::quit_guard_modal(kind, dirty, &s.folders, &t));
    }

    root
}
