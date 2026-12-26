//! Native 40px Open Artifacts Studio titlebar:
//! - Frameless window drag regions + platform chrome insets (`Cx::chrome_insets`)
//! - Back / Forward history controls
//! - Multi-instance switcher pill (`#oa-instance-switch` parity with DoR `rJwehZ6LbdAZFoKF`)
//! - Pinned Home tab + <=5 visible artifact tabs (with dirty/failed status dots) + `+N ▾` overflow
//! - Bus helper & sync status pill + Settings trigger

use rune::{Cx, El, Tx, col, el, row, spacer, text};

use crate::bus_bridge::BusRuntimeState;
use crate::state::{AppState, DesktopScreen, SettingsSection, UpdateBannerState};
use crate::theme::{
    RADIUS_MD, RADIUS_SM, StudioTheme, TITLEBAR_HEIGHT, fonts, mac_light_green, mac_light_red,
    mac_light_yellow,
};

pub fn instance_mark(label: &str, index: usize, compact: bool) -> El {
    let initial = label
        .trim()
        .chars()
        .next()
        .unwrap_or('?')
        .to_ascii_uppercase()
        .to_string();
    let size = if compact { 18.0 } else { 24.0 };
    let radius = if compact { RADIUS_SM } else { RADIUS_MD };
    let font = if compact {
        fonts::BADGE_INITIAL
    } else {
        fonts::BADGE_INITIAL_MD
    };
    el().size(size, size)
        .radius(radius)
        .fill(StudioTheme::instance_mark_color(index))
        .center()
        .a11y_hidden()
        .child(text(initial).font(font).color(rune::Color::WHITE))
}

pub fn oa_brand_mark(size: f32, t: &StudioTheme) -> El {
    let inner = (size * 0.44).round();
    el().size(size, size)
        .radius(3.0)
        .border(1.5, t.text)
        .center()
        .a11y_hidden()
        .child(el().size(inner, inner).radius(1.5).fill(t.accent))
}

pub fn titlebar_view(s: &AppState, cx: &Cx<AppState>, t: &StudioTheme) -> El {
    let wk = cx.window_key();
    let is_secondary = AppState::is_secondary_window(wk);
    let insets = cx.chrome_insets();
    let compact_width = cx.window_width() < 640.0;

    let mut left = row()
        .key("titlebar-left")
        .items_center()
        .gap(8.0)
        .min_w(0.0)
        .grow(1.0);

    // Reserve leading platform inset on macOS/Linux CSD; in headless snapshots where
    // chrome_insets is 0, show subtle macOS-style window dots matching Electron DoR chrome.
    if insets.leading > 0.0 {
        left = left.child(el().w(insets.leading).h(1.0).a11y_hidden());
    } else {
        left = left.child(
            row()
                .key("window-dots")
                .items_center()
                .gap(7.0)
                .px(2.0)
                .a11y_hidden()
                .child(el().size(11.0, 11.0).radius(5.5).fill(mac_light_red()))
                .child(el().size(11.0, 11.0).radius(5.5).fill(mac_light_yellow()))
                .child(el().size(11.0, 11.0).radius(5.5).fill(mac_light_green())),
        );
    }

    let snapshot = s.tabs_for_window(wk).map(|tm| tm.snapshot());
    let active_tab = s.tabs_for_window(wk).map(|tm| tm.active_tab());
    let can_back = active_tab.is_some_and(|tab| tab.can_go_back());
    let can_fwd = active_tab.is_some_and(|tab| tab.can_go_forward());

    // At narrow widths the history buttons would push the tab overflow trigger under the
    // status pill on Settings (which has no history to walk) and beside the wider update pill.
    let narrow_settings = compact_width && s.screen == DesktopScreen::Settings && !is_secondary;
    let update_pill_shown = matches!(
        s.update_state,
        UpdateBannerState::Ready { .. } | UpdateBannerState::Downloading { .. }
    );
    if !narrow_settings && !(compact_width && update_pill_shown) {
        // Back / Forward history controls
        left = left.child(
            row()
                .key("history-controls")
                .items_center()
                .gap(2.0)
                .child(history_btn(
                    "nav-back",
                    "Back",
                    "←",
                    can_back,
                    t,
                    |s, tx| {
                        s.navigate_history(tx.window_key(), false);
                    },
                ))
                .child(history_btn(
                    "nav-forward",
                    "Forward",
                    "→",
                    can_fwd,
                    t,
                    |s, tx| {
                        s.navigate_history(tx.window_key(), true);
                    },
                )),
        );
    }

    // Multi-instance switcher trigger (`#oa-instance-switch`)
    if !is_secondary && !s.registry.instances.is_empty() {
        let active_idx = s
            .registry
            .active_instance_id
            .as_deref()
            .and_then(|id| {
                s.registry
                    .instances
                    .iter()
                    .position(|inst| inst.instance_id == id)
            })
            .unwrap_or(0);
        let active_inst = &s.registry.instances[active_idx];
        let border_col = if s.instance_menu_open {
            t.accent
        } else {
            t.border
        };
        let mut trigger = row()
            .key("oa-instance-switch")
            .role("button")
            .label(format!("Switch instance ({})", active_inst.host()))
            .expanded(s.instance_menu_open)
            .focusable(true)
            .h(28.0)
            .px(7.0)
            .gap(6.0)
            .max_w(if compact_width { 112.0 } else { 184.0 })
            .items_center()
            .radius(RADIUS_MD)
            .fill(t.surface)
            .border(1.0, border_col)
            .hover(t.surface_2)
            .on_press(|s: &mut AppState, _tx: &mut Tx| {
                let next = !s.instance_menu_open;
                s.dismiss_popovers();
                s.instance_menu_open = next;
            })
            .child(instance_mark(&active_inst.label, active_idx, true))
            .child(
                text(active_inst.label.as_str())
                    .font(fonts::XS_MEDIUM)
                    .color(t.text)
                    .truncate(),
            )
            .child(text("▾").font(fonts::XS).color(t.text_2).a11y_hidden());
        if s.instance_menu_open {
            trigger = trigger.border(1.5, t.accent);
        }
        left = left.child(trigger);
    }

    // Tab strip (pinned Home + <=5 visible artifact tabs + `+N ▾` overflow)
    if let Some(snap) = snapshot {
        let in_settings = s.screen == DesktopScreen::Settings && !is_secondary;
        let home_active = !in_settings && snap.active_tab_id == snap.home_tab.id;
        let total_artifact_tabs = snap.visible_tabs.len() + snap.overflow_tabs.len();

        // Settings has its own "← Workspace" button, so the Home tab keeps its name.
        let home_label = if total_artifact_tabs > 0 && !compact_width {
            "Open Artifacts"
        } else {
            "Home"
        };
        let home_id = snap.home_tab.id.clone();

        let mut strip = row()
            .key("oa-tab-strip")
            .role("tablist")
            .label("Open tabs")
            .items_center()
            .gap(4.0)
            .min_w(0.0)
            .grow(1.0)
            .child(
                row()
                    .key("tab-home")
                    .role("tab")
                    .label(home_label)
                    .focusable(true)
                    .h(28.0)
                    .px(9.0)
                    .gap(6.0)
                    .items_center()
                    .radius(RADIUS_MD)
                    .fill(if home_active { t.surface } else { t.chrome })
                    .border(1.0, if home_active { t.border } else { t.divider })
                    .hover(t.surface_2)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.activate_tab(tx.window_key(), &home_id);
                    })
                    .child(oa_brand_mark(13.0, t))
                    .child(text(home_label).font(fonts::XS_MEDIUM).color(t.text)),
            );

        if !snap.visible_tabs.is_empty() && !compact_width {
            strip = strip.child(el().w(1.0).h(18.0).fill(t.divider).a11y_hidden());

            for tab in &snap.visible_tabs {
                let is_active = !in_settings && snap.active_tab_id == tab.id;
                let tab_id_activate = tab.id.clone();
                let tab_id_close = tab.id.clone();

                let mut tab_pill = row()
                    .key(format!("tab-{}", tab.id))
                    .h(28.0)
                    .px(8.0)
                    .gap(5.0)
                    .min_w(72.0)
                    .max_w(168.0)
                    .shrink()
                    .items_center()
                    .radius(RADIUS_MD)
                    .fill(if is_active {
                        t.surface
                    } else {
                        rune::Color::TRANSPARENT
                    })
                    .hover(if is_active { t.surface } else { t.sunken });

                if is_active {
                    tab_pill = tab_pill.border(1.0, t.border);
                }

                let mut main_btn = row()
                    .key(format!("tab-btn-{}", tab.id))
                    .role("tab")
                    .label(tab.title.as_str())
                    .focusable(true)
                    .items_center()
                    .gap(5.0)
                    .min_w(0.0)
                    .grow(1.0)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.activate_tab(tx.window_key(), &tab_id_activate);
                    });

                if tab.load_failed() {
                    main_btn = main_btn
                        .child(el().size(6.0, 6.0).radius(3.0).fill(t.danger).a11y_hidden());
                } else if tab.dirty {
                    main_btn =
                        main_btn.child(el().size(6.0, 6.0).radius(3.0).fill(t.amber).a11y_hidden());
                }

                main_btn = main_btn.child(
                    text(tab.title.as_str())
                        .font(if is_active {
                            fonts::XS_MEDIUM
                        } else {
                            fonts::XS
                        })
                        .color(if is_active { t.text } else { t.text_muted })
                        .truncate(),
                );

                let close_btn = el()
                    .key(format!("tab-close-{}", tab.id))
                    .role("button")
                    .label(format!("Close {}", tab.title))
                    .focusable(true)
                    .size(18.0, 18.0)
                    .radius(RADIUS_SM)
                    .center()
                    .hover(t.sunken)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.close_tab(tx.window_key(), &tab_id_close);
                    })
                    .child(text("×").font(fonts::XS).color(t.text_muted).a11y_hidden());

                strip = strip.child(tab_pill.child(main_btn).child(close_btn));
            }
        }

        let hidden_count = if compact_width {
            total_artifact_tabs
        } else {
            snap.overflow_tabs.len()
        };
        if hidden_count > 0 {
            strip = strip.child(
                row()
                    .key("tab-overflow-trigger")
                    .role("button")
                    .label(format!("{hidden_count} more tabs"))
                    .expanded(s.overflow_open)
                    .focusable(true)
                    .h(28.0)
                    .px(8.0)
                    .items_center()
                    .radius(RADIUS_MD)
                    .fill(t.accent_soft)
                    .border(1.0, t.accent)
                    .on_press(|s: &mut AppState, _tx: &mut Tx| {
                        let next = !s.overflow_open;
                        s.dismiss_popovers();
                        s.overflow_open = next;
                    })
                    .child(
                        text(format!("+{hidden_count} ▾"))
                            .font(fonts::MONO_XS)
                            .color(t.accent_fg),
                    ),
            );
        }

        // Fill remaining space in tab strip with a draggable titlebar handle.
        strip = strip.child(
            el().grow(1.0)
                .h(TITLEBAR_HEIGHT)
                .window_drag()
                .a11y_hidden(),
        );
        left = left.child(strip);
    } else {
        left = left.child(spacer().window_drag());
    }

    // Right side: status pill (Update / Offline / Helper & Sync) + Quick Open + Settings
    let mut right = row().key("titlebar-right").items_center().gap(6.0);

    right = right.child(status_pill(s, compact_width, t));

    if !is_secondary && !compact_width {
        right = right.child(
            row()
                .key("btn-quick-open")
                .role("button")
                .label("Quick Open")
                .focusable(true)
                .h(24.0)
                .px(7.0)
                .items_center()
                .radius(RADIUS_SM)
                .fill(t.surface)
                .border(1.0, t.divider)
                .hover(t.surface_2)
                .on_press(|s: &mut AppState| s.open_quick_open())
                .child(text("⌘K").font(fonts::MONO_XS).color(t.text_muted)),
        );

        let settings_active = s.screen == DesktopScreen::Settings;
        right = right.child(
            row()
                .key("btn-settings")
                .role("button")
                .label("Settings")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .items_center()
                .radius(RADIUS_SM)
                .fill(if settings_active {
                    t.accent_soft
                } else {
                    t.surface
                })
                .border(1.0, if settings_active { t.accent } else { t.divider })
                .hover(t.surface_2)
                .on_press(|s: &mut AppState| {
                    s.dismiss_popovers();
                    if s.screen == DesktopScreen::Settings {
                        s.screen = DesktopScreen::Workspace;
                    } else {
                        s.screen = DesktopScreen::Settings;
                        s.settings_section = SettingsSection::Instances;
                    }
                })
                .child(
                    text("Settings")
                        .font(fonts::XS_MEDIUM)
                        .color(if settings_active {
                            t.accent_fg
                        } else {
                            t.text_2
                        }),
                ),
        );
    }

    if insets.trailing > 0.0 {
        right = right.child(el().w(insets.trailing).h(1.0).a11y_hidden());
    }

    col()
        .key("oa-titlebar")
        .w_full()
        .child(
            row()
                .w_full()
                .h(TITLEBAR_HEIGHT)
                .px(12.0)
                .gap(8.0)
                .items_center()
                .fill(t.chrome)
                .child(left)
                .child(right),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
}

fn history_btn(
    key: &'static str,
    label: &'static str,
    glyph: &'static str,
    enabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut b = el()
        .key(key)
        .role("button")
        .label(label)
        .size(26.0, 26.0)
        .radius(RADIUS_MD)
        .center()
        .child(
            text(glyph)
                .font(fonts::SM_MEDIUM)
                .color(if enabled { t.text_2 } else { t.text_muted })
                .opacity(if enabled { 1.0 } else { 0.45 })
                .a11y_hidden(),
        );
    if enabled {
        b = b.focusable(true).hover(t.sunken).on_press(on_press);
    }
    b
}

/// `.oa-upd-pill`: opens the update card. `full` is the accessible name at every width.
fn update_pill(
    s: &AppState,
    key: &'static str,
    full: &str,
    shown: &str,
    dot: bool,
    t: &StudioTheme,
) -> El {
    let mut pill = row()
        .key(key)
        .role("button")
        .label(full.to_owned())
        .expanded(s.update_open)
        .focusable(true)
        .on_press(|s: &mut AppState| {
            let next = !s.update_open;
            s.dismiss_popovers();
            s.update_open = next;
        })
        .h(24.0)
        .px(9.0)
        .gap(6.0)
        .items_center()
        .radius(RADIUS_SM)
        .fill(t.accent_soft)
        .border(1.0, t.accent);
    if dot {
        pill = pill.child(
            el().size(7.0, 7.0)
                .radius(3.5)
                .fill(t.accent_fg)
                .a11y_hidden(),
        );
    }
    pill.child(
        text(shown.to_owned())
            .font(fonts::XS_MEDIUM)
            .color(t.accent_fg)
            .a11y_hidden(),
    )
}

fn status_pill(s: &AppState, compact: bool, t: &StudioTheme) -> El {
    match &s.update_state {
        UpdateBannerState::Ready { version } => {
            let full = format!("Update ready · v{version}");
            let short = if compact { "Update ready" } else { &full };
            return update_pill(s, "update-ready-pill", &full, short, true, t);
        }
        UpdateBannerState::Downloading { version, percent } => {
            let full = format!("Downloading {version} · {percent}%");
            let short = if compact {
                format!("Updating {percent}%")
            } else {
                full.clone()
            };
            return update_pill(s, "update-downloading-pill", &full, &short, false, t);
        }
        UpdateBannerState::Checking | UpdateBannerState::Idle | UpdateBannerState::Error { .. } => {
        }
    }

    let (bg, fg, dot, label) = if s.offline {
        (t.warning_soft, t.warning, t.warning, "Offline".to_owned())
    } else if s.bus_supervisor.state != BusRuntimeState::Running {
        (
            if s.bus_supervisor.state == BusRuntimeState::Error {
                t.danger_soft
            } else {
                t.warning_soft
            },
            if s.bus_supervisor.state == BusRuntimeState::Error {
                t.danger
            } else {
                t.warning
            },
            if s.bus_supervisor.state == BusRuntimeState::Error {
                t.danger
            } else {
                t.warning
            },
            s.bus_supervisor.state.pill_label().to_owned(),
        )
    } else {
        let count = s.bus_status.live_agent_count;
        let text_label = if compact {
            if count > 0 {
                format!("{count} live")
            } else {
                "Synced".to_owned()
            }
        } else if count > 0 {
            let noun = if count == 1 { "agent" } else { "agents" };
            format!("{count} {noun} live · Synced")
        } else {
            "Synced".to_owned()
        };
        (t.success_soft, t.success, t.success, text_label)
    };

    row()
        .key("helper-status-pill")
        .role("button")
        .label("Desktop helper status")
        .expanded(s.helper_open)
        .focusable(true)
        .h(22.0)
        .px(7.0)
        .gap(5.0)
        .items_center()
        .radius(RADIUS_SM)
        .fill(bg)
        .border(
            1.0,
            if s.helper_open {
                t.accent
            } else {
                rune::Color::TRANSPARENT
            },
        )
        .on_press(|s: &mut AppState| {
            let next = !s.helper_open;
            s.dismiss_popovers();
            s.helper_open = next;
        })
        .child(el().size(6.0, 6.0).radius(3.0).fill(dot).a11y_hidden())
        .child(text(label).font(fonts::XS_MEDIUM).color(fg))
}
