//! Popovers, floating overlays, and solo screens:
//! - `tab_overflow_popover`: `+N ▾` dropdown listing all open tabs
//! - `helper_popover`: live `oa-bus` daemon status, socket path, and connected agents roster
//! - `quick_open_modal`: Spotlight Quick Open (`⌘K` / `Ctrl+K`) with live filter
//! - `find_bar_overlay`: floating Find-in-Page (`⌘F` / `Ctrl+F`) rendered directly in Rune
//! - `quit_guard_modal`: Unsaved-changes confirmation (`Cancel`, `Quit anyway`, `Wait & save`)
//! - `signin_screen`: First-run / workspace sign-in solo window
//! - `tray_popover_screen`: Multi-instance Menu Bar / System Tray status popover

use rune::{
    Align, Color, Cx, El, Icon, ScrollSpec, Side, Tx, col, el, icon, row, spacer, text, text_input,
};

use crate::bus_bridge::BusRuntimeState;
use crate::instances::InstanceConnectionStatus;
use crate::state::{
    AppState, DesktopScreen, OnboardingStep, QuickOpenKind, QuitPromptKind, SyncedFolderInfo,
    UpdateBannerState,
};
use crate::tabs::DesktopTab;
use crate::theme::{
    RADIUS_LG, RADIUS_MD, RADIUS_MODAL, RADIUS_POPOVER, RADIUS_SM, StudioTheme, TITLEBAR_HEIGHT,
    fonts,
};
use crate::ui::instances_ui::{ButtonVariant, studio_button};
use crate::ui::titlebar::{instance_mark, oa_brand_mark};

pub fn tab_overflow_popover(s: &AppState, cx: &Cx<AppState>, t: &StudioTheme) -> El {
    let wk = cx.window_key();
    let Some(snap) = s.tabs_for_window(wk).map(|tm| tm.snapshot()) else {
        return el();
    };
    let mut pop = col()
        .key("tab-overflow-popover")
        .role("dialog")
        .label("Open tabs")
        .on_escape(|s: &mut AppState, _| s.overflow_open = false)
        .w(280.0)
        .padding(6.0)
        .gap(2.0)
        .radius(RADIUS_POPOVER)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(6.0, 18.0, t.shadow_color)
        .anchored("tab-overflow-trigger", Side::Bottom, Align::Start, 4.0)
        .child(
            text(format!(
                "Open tabs ({})",
                snap.visible_tabs.len() + snap.overflow_tabs.len()
            ))
            .font(fonts::XS_MEDIUM)
            .color(t.text_muted)
            .px(8.0)
            .py(4.0),
        );

    for tab in snap.visible_tabs.iter().chain(snap.overflow_tabs.iter()) {
        let is_active = tab.id == snap.active_tab_id;
        let act_id = tab.id.clone();
        let close_id = tab.id.clone();
        pop = pop.child(
            row()
                .w_full()
                .items_center()
                .gap(4.0)
                .px(6.0)
                .py(5.0)
                .radius(RADIUS_MD)
                .fill(if is_active {
                    t.accent_soft
                } else {
                    Color::TRANSPARENT
                })
                .hover(t.surface_2)
                .child(
                    row()
                        .key(format!("overflow-tab-{}", tab.id))
                        .role("button")
                        .label(tab.title.as_str())
                        .focusable(true)
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(6.0)
                        .items_center()
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            s.activate_tab(tx.window_key(), &act_id);
                        })
                        .child(if tab.dirty {
                            el().size(6.0, 6.0).radius(3.0).fill(t.amber)
                        } else {
                            el().size(6.0, 6.0).radius(3.0).fill(Color::TRANSPARENT)
                        })
                        .child(
                            text(tab.title.as_str())
                                .font(if is_active { fonts::SM_SEMI } else { fonts::SM })
                                .color(if is_active { t.accent_fg } else { t.text })
                                .truncate(),
                        ),
                )
                .child(
                    el().key(format!("overflow-close-{}", tab.id))
                        .role("button")
                        .label(format!("Close {}", tab.title))
                        .focusable(true)
                        .size(20.0, 20.0)
                        .radius(RADIUS_SM)
                        .center()
                        .hover(t.sunken)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            s.close_tab(tx.window_key(), &close_id);
                        })
                        .child(text("×").font(fonts::XS).color(t.text_muted)),
                ),
        );
    }

    pop
}

pub fn helper_popover(s: &AppState, t: &StudioTheme) -> El {
    let running = s.bus_supervisor.state == BusRuntimeState::Running;
    let mut pop = col()
        .key("helper-popover")
        .role("dialog")
        .label("Desktop helper")
        .on_escape(|s: &mut AppState, _| s.helper_open = false)
        .w(320.0)
        .padding(14.0)
        .gap(10.0)
        .radius(RADIUS_POPOVER)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(6.0, 18.0, t.shadow_color)
        .anchored("helper-status-pill", Side::Bottom, Align::End, 4.0)
        .child(
            row()
                .w_full()
                .items_center()
                .child(
                    text("Desktop helper (oa-bus)")
                        .font(fonts::SM_SEMI)
                        .color(t.text),
                )
                .child(spacer())
                .child(
                    text(if running { "Connected" } else { "Offline" })
                        .font(fonts::XS_SEMI)
                        .color(if running { t.success_fg } else { t.warning }),
                ),
        )
        .child(
            text(format!("Socket: {}", s.bus_status.socket_path.display()))
                .font(fonts::MONO_XS)
                .color(t.text_muted)
                .wrap(),
        );

    if !s.bus_status.live_agents.is_empty() {
        let mut roster = col()
            .w_full()
            .padding(8.0)
            .gap(6.0)
            .radius(RADIUS_MD)
            .fill(t.surface_2)
            .border(1.0, t.divider)
            .child(
                text("LIVE AGENTS ON BUS")
                    .font(fonts::MONO_XS)
                    .color(t.text_muted),
            );
        for agent in &s.bus_status.live_agents {
            roster = roster.child(
                row()
                    .w_full()
                    .items_center()
                    .gap(6.0)
                    .child(el().size(6.0, 6.0).radius(3.0).fill(t.success))
                    .child(text(agent.name.as_str()).font(fonts::XS_SEMI).color(t.text))
                    .child(spacer())
                    .child(
                        text(format!("{} · {}", agent.kind, agent.namespace))
                            .font(fonts::MONO_XS)
                            .color(t.text_muted),
                    ),
            );
        }
        pop = pop.child(roster);
    }

    pop.child(
        row()
            .w_full()
            .gap(8.0)
            .child(studio_button(
                "helper-recheck",
                "Re-check bus",
                ButtonVariant::Default,
                false,
                t,
                |s, _| crate::desktop::spawn_bus_probe(s),
            ))
            .child(spacer())
            .child(studio_button(
                "helper-open-settings",
                "AI apps…",
                ButtonVariant::Primary,
                false,
                t,
                |s, _| {
                    s.helper_open = false;
                    s.screen = DesktopScreen::Settings;
                    s.settings_section = crate::state::SettingsSection::AiApps;
                },
            )),
    )
}

pub fn quick_open_modal(s: &AppState, cx: &Cx<AppState>, t: &StudioTheme) -> El {
    let wk = cx.window_key();
    let items = s.quick_open_items(wk);
    let selected = if items.is_empty() {
        0
    } else {
        s.quick_open_selected.min(items.len() - 1)
    };

    let mut list = col().key("quick-open-list").w_full().gap(2.0).padding(6.0);
    if items.is_empty() {
        list = list.child(
            text("No matching artifacts, instances, or commands")
                .font(fonts::SM)
                .color(t.text_muted)
                .padding(12.0),
        );
    } else {
        for (idx, item) in items.iter().take(9).enumerate() {
            let is_sel = idx == selected;
            let item_id = item.id.clone();
            let kind_glyph = match item.kind {
                QuickOpenKind::Tab => "◫",
                QuickOpenKind::Instance => "◈",
                QuickOpenKind::Folder => "▣",
                QuickOpenKind::Command => "⌘",
            };
            let kind_color = match item.kind {
                QuickOpenKind::Tab | QuickOpenKind::Instance => t.accent_fg,
                QuickOpenKind::Folder => t.success_fg,
                QuickOpenKind::Command => t.text_2,
            };

            let mut row_el = row()
                .key(format!("quickopen-opt-{idx}"))
                .role("option")
                .label(format!("{} {}", item.title, item.subtitle))
                .focusable(true)
                .w_full()
                .px(10.0)
                .py(8.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_MD)
                .fill(if is_sel {
                    t.accent_soft
                } else {
                    Color::TRANSPARENT
                })
                .hover(t.surface_2)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    let wk = tx.window_key().map(str::to_owned);
                    s.select_quick_open_item(&item_id, wk.as_deref(), tx);
                })
                .child(text(kind_glyph).font(fonts::SM).color(kind_color))
                .child(
                    row()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(6.0)
                        .items_center()
                        .child(text(item.title.as_str()).font(fonts::SM_SEMI).color(t.text))
                        .child(
                            text(format!("· {}", item.subtitle))
                                .font(fonts::XS)
                                .color(t.text_muted)
                                .truncate(),
                        ),
                );
            if let Some(badge) = &item.badge {
                row_el = row_el.child(
                    row()
                        .h(18.0)
                        .px(6.0)
                        .center()
                        .radius(RADIUS_SM)
                        .fill(if badge == "Synced" || badge == "Connected" {
                            t.success_soft
                        } else {
                            t.sunken
                        })
                        .child(text(badge.as_str()).font(fonts::MONO_XS).color(
                            if badge == "Synced" || badge == "Connected" {
                                t.success
                            } else {
                                t.text_muted
                            },
                        )),
                );
            }
            list = list.child(row_el);
        }
    }

    let palette = col()
        .key("quick-open-modal")
        .role("dialog")
        .label("Quick Open")
        .modal_tx(true, |s: &mut AppState, _| s.quick_open = false)
        .w(560.0)
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(12.0, 32.0, t.shadow_color)
        .child(
            row()
                .w_full()
                .px(14.0)
                .py(11.0)
                .gap(8.0)
                .items_center()
                .child(text("⌕").font(fonts::MD).color(t.text_muted))
                .child(
                    text_input(&s.quick_open_query, fonts::MD)
                        .key("quick-open-input")
                        .label("Quick Open")
                        .placeholder(
                            "Search artifacts, tabs, instances, folders, and commands…",
                            t.text_muted,
                        )
                        .color(t.text)
                        .grow(1.0)
                        .on_edit(|s: &mut AppState| &mut s.quick_open_query)
                        .on_submit(|s: &mut AppState, tx: &mut Tx| {
                            let wk = tx.window_key().map(str::to_owned);
                            let items = s.quick_open_items(wk.as_deref());
                            if let Some(item) =
                                items.get(s.quick_open_selected).or_else(|| items.first())
                            {
                                let id = item.id.clone();
                                s.select_quick_open_item(&id, wk.as_deref(), tx);
                            }
                        }),
                )
                .child(
                    row()
                        .h(20.0)
                        .px(6.0)
                        .center()
                        .radius(RADIUS_SM)
                        .fill(t.sunken)
                        .child(text("⌘K").font(fonts::MONO_XS).color(t.text_muted)),
                ),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
        .child(list);

    col()
        .key("quick-open-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(t.scrim)
        .items_center()
        .pt(76.0)
        .px(16.0)
        .child(palette)
}

/// Floating Find-in-Page bar rendered natively by Rune (no second Electron `WebContentsView`).
const SEARCH_ICON: Icon = find_icon(
    "find-search",
    r#"<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/></g>"#,
);
const PREV_ICON: Icon = find_icon(
    "find-previous",
    r#"<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></g>"#,
);
const NEXT_ICON: Icon = find_icon(
    "find-next",
    r#"<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></g>"#,
);
const CLOSE_ICON: Icon = find_icon(
    "find-close",
    r#"<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M6 18 18 6"/></g>"#,
);

const fn find_icon(name: &'static str, body: &'static str) -> Icon {
    Icon {
        name,
        view: 24.0,
        body,
    }
}

fn find_button(
    key: &'static str,
    label: &'static str,
    image: &'static Icon,
    enabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut button = el()
        .key(key)
        .role("button")
        .label(label)
        .size(30.0, 30.0)
        .radius(RADIUS_MD)
        .center()
        .child(
            icon(image, 16.0)
                .color(if enabled { t.text_2 } else { t.text_muted })
                .a11y_hidden(),
        );
    if enabled {
        button = button.focusable(true).hover(t.sunken).on_press(on_press);
    }
    button
}

/// `FindBar.tsx` and `find.css`: a 44px bar, placed by `findBounds`.
pub fn find_bar_overlay(s: &AppState, window_width: f32, t: &StudioTheme) -> El {
    let inset = if window_width <= 520.0 { 10.0 } else { 12.0 };
    let width = (window_width - 2.0 * inset).clamp(0.0, 378.0);
    let empty = s.find_query.text.trim().is_empty();
    let counted = !empty && s.find_counted;
    let counter = if counted {
        format!("{} / {}", s.find_active_match, s.find_total_matches)
    } else {
        String::new()
    };
    let none = counted && s.find_total_matches == 0;
    // A native webview reports no count, so only a counted zero disables stepping.
    let can_step = !empty && !none;

    let mut field = row()
        .key("find-field")
        .grow(1.0)
        .min_w(0.0)
        .h(30.0)
        .px(9.0)
        .gap(8.0)
        .mr(4.0)
        .items_center()
        .radius(RADIUS_MD)
        .fill(t.surface_2)
        .border(1.0, t.border_strong)
        .focus_within_ring(2.0, 0.0, t.accent)
        .child(icon(&SEARCH_ICON, 16.0).color(t.text_muted).a11y_hidden())
        .child(
            text_input(&s.find_query, fonts::SM)
                .key("find-bar-input")
                .label("Find in page")
                .placeholder("Find in page", t.text_muted)
                .color(t.text)
                .grow(1.0)
                .min_w(0.0)
                .on_edit(|s: &mut AppState| &mut s.find_query)
                .on_input_change(|s: &mut AppState, _| s.recompute_find_matches())
                .on_submit(|s: &mut AppState, _| s.step_find_match(true)),
        );
    if counted {
        field = field.child(text(counter).font(fonts::STEP).color(if none {
            t.danger
        } else {
            t.text_muted
        }));
    }

    row()
        .key("oa-find-bar")
        .role("search")
        .label("Find in page")
        .on_escape(|s: &mut AppState, _| s.close_find())
        .pin(None, Some(TITLEBAR_HEIGHT + 1.0 + inset), Some(inset), None)
        .w(width)
        .h(44.0)
        .padding(6.0)
        .gap(2.0)
        .items_center()
        .radius(RADIUS_LG)
        .fill(t.surface)
        .border(1.0, t.divider)
        .shadow(6.0, 18.0, t.shadow_color)
        .child(field)
        .child(find_button(
            "find-prev",
            "Previous match",
            &PREV_ICON,
            can_step,
            t,
            |s, _| s.step_find_match(false),
        ))
        .child(find_button(
            "find-next",
            "Next match",
            &NEXT_ICON,
            can_step,
            t,
            |s, _| s.step_find_match(true),
        ))
        .child(el().w(1.0).h(16.0).mx(3.0).fill(t.divider).a11y_hidden())
        .child(find_button(
            "find-close",
            "Close Find",
            &CLOSE_ICON,
            true,
            t,
            |s, _| s.close_find(),
        ))
}

fn card_button(
    key: &'static str,
    label: &'static str,
    accent: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .h(24.0)
        .px(8.0)
        .center()
        .radius(RADIUS_MD)
        // `.oa-btn.accent` is filled with the text color and fades on hover.
        .fill(if accent { t.text } else { Color::TRANSPARENT })
        .hover(if accent { t.text.alpha(0.88) } else { t.sunken })
        .on_press(on_press)
        .child(
            text(label)
                .font(fonts::XS_MEDIUM)
                .color(if accent { t.surface } else { t.text_2 })
                .a11y_hidden(),
        )
}

fn card_tag(label: String, fill: Color, color: Color) -> El {
    row()
        .h(18.0)
        .px(6.0)
        .center()
        .radius(RADIUS_SM)
        .fill(fill)
        .child(text(label).font(fonts::XS_MEDIUM).color(color))
}

/// `UpdatePopover.tsx`, under the title bar pill. Tabs do not restore here yet, so the card
/// does not promise it.
pub fn update_card(s: &AppState, window_width: f32, t: &StudioTheme) -> Option<El> {
    let compact = window_width <= 560.0;
    let shell = |name: String| {
        col()
            .key("update-card")
            .role("dialog")
            .label(name)
            .on_escape(|s: &mut AppState, _| s.update_open = false)
            .pin(compact.then_some(8.0), Some(46.0), Some(8.0), None)
            .w(if compact { window_width - 16.0 } else { 278.0 })
            .padding(15.0)
            .gap(9.0)
            .radius(RADIUS_LG)
            .fill(t.surface)
            // `--oa-shadow-2`: a 1px outline and a soft drop.
            .border(1.0, t.border_strong)
            .shadow(4.0, 14.0, t.shadow_color)
    };
    let header = |title: String, font, tag: El| {
        row()
            .w_full()
            .items_center()
            .gap(8.0)
            .child(text(title).font(font).color(t.text))
            .child(spacer())
            .child(tag)
    };
    match &s.update_state {
        UpdateBannerState::Downloading { version, percent } => {
            let title = format!("Downloading v{version}");
            let percent = (*percent).min(100);
            let track = window_width.min(if compact { window_width - 16.0 } else { 278.0 }) - 32.0;
            Some(
                shell(title.clone())
                    .child(header(
                        title,
                        fonts::SM_SEMI,
                        card_tag(format!("{percent}%"), t.accent_soft, t.accent_fg),
                    ))
                    .child(
                        row()
                            .w_full()
                            .h(6.0)
                            .radius(3.0)
                            .fill(t.sunken)
                            .role("progressbar")
                            .label(format!("Download progress for Open Artifacts {version}"))
                            .child(
                                el().w(track * f32::from(percent) / 100.0)
                                    .h(6.0)
                                    .radius(3.0)
                                    .fill(t.accent),
                            ),
                    )
                    .child(
                        text(
                            "Downloading quietly in the background. Keep writing without \
                             interruption.",
                        )
                        .font(fonts::XS)
                        .color(t.text_muted)
                        .wrap(),
                    ),
            )
        }
        UpdateBannerState::Ready { version } => {
            let title = format!("Open Artifacts {version}");
            Some(
                shell(format!("{title} ready"))
                    .child(header(
                        title,
                        fonts::MD_SEMI,
                        card_tag("Ready".into(), t.success_soft, t.success_fg),
                    ))
                    .child(
                        row()
                            .w_full()
                            .gap(6.0)
                            .mt(2.0)
                            .child(spacer())
                            .child(card_button("update-later", "Later", false, t, |s, _| {
                                s.update_open = false;
                            }))
                            .child(card_button(
                                "update-restart",
                                "Restart to update",
                                true,
                                t,
                                |s, tx| {
                                    s.update_open = false;
                                    s.restart_to_install(tx);
                                },
                            )),
                    ),
            )
        }
        _ => None,
    }
}

pub fn quit_guard_modal(
    kind: QuitPromptKind,
    dirty_tabs: &[DesktopTab],
    folders: &[SyncedFolderInfo],
    t: &StudioTheme,
) -> El {
    let heading = match kind {
        QuitPromptKind::CloseTab => "Unsaved edits in this tab",
        QuitPromptKind::CloseWindow => "Unsaved edits before closing window",
        QuitPromptKind::QuitApp => "Unsaved edits before quitting",
        QuitPromptKind::InstallUpdate => "Unsaved edits before updating",
    };

    let mut tab_list = col()
        .w_full()
        .padding(10.0)
        .gap(4.0)
        .radius(RADIUS_LG)
        .fill(t.surface_2)
        .border(1.0, t.divider);
    for tab in dirty_tabs {
        tab_list = tab_list.child(
            row()
                .items_center()
                .gap(6.0)
                .child(el().size(6.0, 6.0).radius(3.0).fill(t.amber))
                .child(
                    text(tab.title.as_str())
                        .font(fonts::SM_MEDIUM)
                        .color(t.text),
                ),
        );
    }

    // Closing a tab or window leaves folder sync running; only quitting interrupts it.
    let pending_folders = folders.iter().filter(|f| {
        matches!(
            kind,
            QuitPromptKind::QuitApp | QuitPromptKind::InstallUpdate
        ) && f.pending_changes > 0
    });
    for folder in pending_folders {
        let noun = if folder.pending_changes == 1 {
            "change"
        } else {
            "changes"
        };
        tab_list = tab_list.child(
            row()
                .items_center()
                .gap(6.0)
                .child(el().size(6.0, 6.0).radius(3.0).fill(t.amber))
                .child(
                    text(format!(
                        "{}: {} pending {noun}",
                        folder.display_name, folder.pending_changes
                    ))
                    .font(fonts::SM_MEDIUM)
                    .color(t.text),
                ),
        );
    }

    let first_dirty_id = dirty_tabs.first().map(|t| t.id.clone());

    let modal = col()
        .key("quit-guard-modal")
        .role("dialog")
        .label(heading)
        .modal_tx(true, |s: &mut AppState, _| s.quit_prompt = None)
        .w_full()
        .max_w(430.0)
        .padding(20.0)
        .gap(12.0)
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(10.0, 28.0, t.shadow_color)
        .child(text(heading).font(fonts::LG_SEMI).color(t.text))
        .child(
            text(
                "Wait for Open Artifacts to finish syncing your edits, or continue without saving.",
            )
            .font(fonts::SM)
            .color(t.text_muted)
            .wrap(),
        )
        .child(tab_list)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .child(spacer())
                .child(studio_button(
                    "quit-guard-cancel",
                    "Cancel",
                    ButtonVariant::Default,
                    false,
                    t,
                    |s, _| s.quit_prompt = None,
                ))
                .child(studio_button(
                    "quit-guard-discard",
                    if kind == QuitPromptKind::CloseTab {
                        "Close anyway"
                    } else if kind == QuitPromptKind::InstallUpdate {
                        "Update anyway"
                    } else {
                        "Quit anyway"
                    },
                    ButtonVariant::Danger,
                    false,
                    t,
                    move |s, tx| {
                        s.quit_prompt = None;
                        match kind {
                            QuitPromptKind::CloseTab => {
                                let wk = tx.window_key().map(str::to_owned);
                                if let Some(id) = &first_dirty_id
                                    && let Some(tm) = s.tabs_for_window_mut(wk.as_deref())
                                {
                                    tm.mark_tab_dirty(id, false);
                                    tm.close_tab(id);
                                    s.sync_active_webview(wk.as_deref());
                                }
                            }
                            QuitPromptKind::CloseWindow => {
                                if let Some(tm) = s.tabs_for_window_mut(tx.window_key()) {
                                    tm.clear_all_dirty();
                                }
                                tx.close_window();
                            }
                            QuitPromptKind::InstallUpdate => {
                                for tm in s.tab_managers.values_mut() {
                                    tm.clear_all_dirty();
                                }
                                s.folder_sync.cancel_all_uploads();
                                s.launch_installer(tx);
                            }
                            QuitPromptKind::QuitApp => {
                                for tm in s.tab_managers.values_mut() {
                                    tm.clear_all_dirty();
                                }
                                s.memory.cancel_scan();
                                // The user chose to quit: the guard must not ask again.
                                s.folder_sync.cancel_all_uploads();
                                s.quit_cleared = true;
                                tx.quit();
                            }
                        }
                    },
                ))
                .child(studio_button(
                    "quit-guard-wait",
                    "Wait & save",
                    ButtonVariant::Primary,
                    false,
                    t,
                    move |s, _| {
                        for tm in s.tab_managers.values_mut() {
                            tm.clear_all_dirty();
                        }
                        s.quit_prompt = None;
                        s.status_line = "Synced pending tab edits cleanly".into();
                        if matches!(
                            kind,
                            QuitPromptKind::QuitApp | QuitPromptKind::InstallUpdate
                        ) {
                            s.sync_all_folders();
                        }
                    },
                )),
        );

    el().key("quit-guard-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(t.scrim)
        .padding(16.0)
        .center()
        .child(modal)
}

pub fn signin_screen(s: &AppState, t: &StudioTheme) -> El {
    let mut card = col()
        .key("signin-card")
        .w(440.0)
        .padding(28.0)
        .gap(14.0)
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(10.0, 28.0, t.shadow_color)
        .items_center()
        .child(
            el().size(48.0, 48.0)
                .radius(12.0)
                .fill(t.surface_2)
                .border(1.0, t.divider)
                .center()
                .child(oa_brand_mark(24.0, t)),
        )
        .child(
            text("Sign in to your workspace")
                .font(fonts::XL_SEMI)
                .color(t.text),
        )
        .child(
            text("Use the name of your workspace or its web address. We'll open your browser to sign you in.")
                .font(fonts::SM)
                .color(t.text_muted)
                .w_full()
                .wrap(),
        )
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(
                    text("Workspace name or website")
                        .font(fonts::XS_MEDIUM)
                        .color(t.text_2),
                )
                .child(
                    text_input(&s.signin_input, fonts::SM)
                        .key("signin-workspace-input")
                        .label("Workspace name or website")
                        .placeholder("hq.open-artifacts.app", t.text_muted)
                        .color(t.text)
                        .w_full()
                        .px(10.0)
                        .py(8.0)
                        .radius(RADIUS_MD)
                        .fill(t.surface)
                        .border(1.0, t.border)
                        .on_edit(|s: &mut AppState| &mut s.signin_input)
                        .on_submit(|s: &mut AppState, tx: &mut Tx| {
                            let _ = crate::desktop::start_loopback_browser_signin(s, tx);
                        }),
                ),
        );

    if let Some(err) = &s.signin_error {
        card = card.child(
            row()
                .role("alert")
                .w_full()
                .px(10.0)
                .py(8.0)
                .radius(RADIUS_MD)
                .fill(t.danger_soft)
                .child(text(err.as_str()).font(fonts::XS).color(t.danger).wrap()),
        );
    }

    if let Some(waiting) = &s.signin_waiting_origin {
        card = card.child(
            row()
                .role("status")
                .w_full()
                .px(10.0)
                .py(8.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_MD)
                .fill(t.accent_soft)
                .child(
                    text(format!("Waiting for browser sign-in at {waiting}…"))
                        .font(fonts::XS)
                        .color(t.accent_fg)
                        .grow(1.0)
                        .wrap(),
                )
                .child(studio_button(
                    "signin-cancel-waiting",
                    "Cancel",
                    ButtonVariant::Default,
                    false,
                    t,
                    |s, _| s.cancel_pending_signin(),
                )),
        );
    }

    card = card.child(
        row()
            .w_full()
            .gap(8.0)
            .child(studio_button(
                "signin-continue-btn",
                "Continue in browser",
                ButtonVariant::Primary,
                false,
                t,
                |s, tx| {
                    let _ = crate::desktop::start_loopback_browser_signin(s, tx);
                },
            ))
            .child(spacer())
            .child(studio_button(
                "signin-back-workspace",
                "Back",
                ButtonVariant::Default,
                s.registry.instances.is_empty(),
                t,
                |s, _| {
                    s.screen = DesktopScreen::Workspace;
                },
            )),
    );

    col()
        .key("signin-screen")
        .w_full()
        .h_full()
        .fill(t.bg)
        .center()
        .child(card)
}

const DESKTOP_STARTER_PROMPT: &str = "Publish a private starter page in Open Artifacts with a short summary of what we can work on together.";

/// Compact button matching `.oa-df-btn` / `.oa-df-btn.is-primary` in `connector-setup.css` (`#5851`).
fn df_button(
    key: impl Into<String>,
    label: impl Into<String>,
    primary: bool,
    disabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let key_str: String = key.into();
    let label_str: String = label.into();
    let (bg, fg, border, hover_bg) = if primary {
        (t.accent, t.accent_text, t.accent, t.accent_fg)
    } else {
        (Color::TRANSPARENT, t.text, t.border, t.surface_2)
    };
    let mut btn = row()
        .key(key_str)
        .role("button")
        .label(label_str.as_str())
        .h(30.0)
        .px(12.0)
        .center()
        .radius(RADIUS_MD)
        .fill(bg)
        .border(1.0, border)
        .opacity(if disabled { 0.6 } else { 1.0 })
        .child(
            text(label_str)
                .font(fonts::SM_MEDIUM)
                .color(fg)
                .a11y_hidden(),
        );
    if !disabled {
        btn = btn.focusable(true).hover(hover_bg).on_press(on_press);
    }
    btn
}

/// 3-step Desktop-first onboarding screen (`#5851`, DoR `ZH37HuGwvm3RiH9o`), ported 1:1 from
/// `DesktopFirstFlow` in `apps/desktop/src/renderer/components/OnboardingConnectView.tsx`
/// and `.oa-df-*` in `apps/desktop/src/renderer/components/connector-setup.css`.
pub fn onboarding_screen(s: &AppState, t: &StudioTheme) -> El {
    let steps = [
        (OnboardingStep::ConnectAiApps, "1 Connect AI apps"),
        (OnboardingStep::ImportMemories, "2 Import memories"),
        (OnboardingStep::FirstPage, "3 First page"),
    ];
    let mut step_bar = row()
        .key("onboarding-steps")
        .w_full()
        .flex_wrap()
        .gap(16.0)
        .mb(16.0);
    for (step, label) in steps {
        let active = s.onboarding_step == step;
        step_bar = step_bar.child(
            row()
                .key(format!("onboarding-step-{}", label.replace(' ', "-")))
                .role("button")
                .label(label)
                .focusable(true)
                .on_press(move |s: &mut AppState| {
                    if step == OnboardingStep::ImportMemories {
                        s.show_import_step();
                    } else {
                        s.onboarding_step = step;
                    }
                })
                .child(
                    text(label)
                        .font(if active {
                            fonts::STEP_ACTIVE
                        } else {
                            fonts::STEP
                        })
                        .color(if active { t.text } else { t.text_2 }),
                ),
        );
    }

    let step_content = match s.onboarding_step {
        OnboardingStep::ConnectAiApps => {
            let mut list = col()
                .key("onboarding-app-list")
                .w_full()
                .min_h(0.0)
                .shrink()
                .scroll(ScrollSpec::default())
                .radius(RADIUS_LG)
                .fill(t.surface)
                .border(1.0, t.divider);
            let detected: Vec<_> = s.connectors.iter().filter(|c| c.detected).collect();
            for (idx, conn) in detected.iter().enumerate() {
                if idx > 0 {
                    list = list.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
                }
                let connected = s
                    .active_instance()
                    .is_some_and(|inst| s.registry.has_connector_grant(&conn.id, &inst.instance_id));
                let cid = conn.id.clone();
                let inst_id = s
                    .active_instance()
                    .map(|inst| inst.instance_id.clone())
                    .unwrap_or_default();
                list = list.child(
                    row()
                        .w_full()
                        .px(14.0)
                        .py(12.0)
                        .gap(10.0)
                        .items_center()
                        .child(
                            col()
                                .grow(1.0)
                                .min_w(0.0)
                                .gap(1.0)
                                .child(
                                    text(conn.display_name.as_str())
                                        .font(fonts::SM_SEMI)
                                        .color(t.text),
                                )
                                .child(
                                    text(if connected { "Connected" } else { "Found" })
                                        .font(fonts::STEP)
                                        .color(t.text_2),
                                ),
                        )
                        .child(df_button(
                            format!("onboard-connect-{}", conn.id),
                            if connected { "Connected" } else { "Connect" },
                            false,
                            connected,
                            t,
                            move |s, _| {
                                if !inst_id.is_empty() {
                                    s.toggle_connector_grant(&cid, &inst_id);
                                }
                            },
                        )),
                );
            }
            col()
                .w_full()
                .min_h(0.0)
                .shrink()
                .child(
                    text("Connect your AI apps")
                        .font(fonts::H18_SEMI)
                        .color(t.text)
                        .mb(4.0),
                )
                .child(
                    text("We found these on this computer.")
                        .font(fonts::SM)
                        .color(t.text_2)
                        .mb(12.0),
                )
                .child(list)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .mt(14.0)
                        .child(df_button(
                            "onboard-skip-apps",
                            "Skip",
                            false,
                            false,
                            t,
                            |s, _| s.show_import_step(),
                        ))
                        .child(spacer())
                        .child(df_button(
                            "onboard-continue-apps",
                            "Continue",
                            true,
                            false,
                            t,
                            |s, _| s.show_import_step(),
                        )),
                )
        }
        OnboardingStep::ImportMemories => col()
            .w_full()
            .child(
                text("Bring what your agents should know")
                    .font(fonts::H18_SEMI)
                    .color(t.text)
                    .mb(4.0),
            )
            .child(
                text("Optional. Nothing is sent until you review it.")
                    .font(fonts::SM)
                    .color(t.text_2)
                    .mb(12.0),
            )
            .child(
                row()
                    .w_full()
                    .px(14.0)
                    .py(12.0)
                    .gap(10.0)
                    .items_center()
                    .radius(RADIUS_LG)
                    .fill(t.surface)
                    .border(1.0, t.divider)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(
                                text("Import memories from conversations")
                                    .font(fonts::SM_SEMI)
                                    .color(t.text)
                                    .wrap(),
                            )
                            .child(
                                text(if s.memory.flags.context_bootstrap {
                                    "Choose apps, preview what leaves this computer, then approve each one."
                                } else {
                                    "Memory import is not enabled on this workspace yet."
                                })
                                    .font(fonts::STEP)
                                    .color(t.text_2)
                                    .wrap(),
                            ),
                    )
                    .child(df_button(
                        "onboard-scan-memories",
                        "Scan",
                        false,
                        !s.memory.flags.context_bootstrap,
                        t,
                        |s, _| s.open_memory_import(),
                    )),
            )
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .mt(14.0)
                    .child(df_button(
                        "onboard-back-memories",
                        "Back",
                        false,
                        false,
                        t,
                        |s, _| s.onboarding_step = OnboardingStep::ConnectAiApps,
                    ))
                    .child(spacer())
                    .child(df_button(
                        "onboard-skip-memories",
                        "Skip for now",
                        true,
                        false,
                        t,
                        |s, _| s.onboarding_step = OnboardingStep::FirstPage,
                    )),
            ),
        OnboardingStep::FirstPage => col()
            .w_full()
            .child(
                text("Make your first page")
                    .font(fonts::H18_SEMI)
                    .color(t.text)
                    .mb(4.0),
            )
            .child(
                text("Your connected agent publishes a private starter page.")
                    .font(fonts::SM)
                    .color(t.text_2)
                    .mb(12.0),
            )
            .child(
                row()
                    .w_full()
                    .px(14.0)
                    .py(12.0)
                    .gap(10.0)
                    .items_center()
                    .radius(RADIUS_LG)
                    .fill(t.surface)
                    .border(1.0, t.divider)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(1.0)
                            .child(text("Starter page").font(fonts::SM_SEMI).color(t.text))
                            .child(
                                text(if s.onboarding_starter_copied {
                                    "Prompt copied"
                                } else {
                                    "Waiting for your agent…"
                                })
                                .font(fonts::STEP)
                                .color(t.text_2),
                            ),
                    )
                    .child(df_button(
                        "onboard-copy-prompt",
                        "Copy prompt",
                        false,
                        false,
                        t,
                        |s, tx| {
                            tx.copy(DESKTOP_STARTER_PROMPT);
                            s.onboarding_starter_copied = true;
                        },
                    )),
            )
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .mt(14.0)
                    .child(df_button(
                        "onboard-back-first-page",
                        "Back",
                        false,
                        false,
                        t,
                        |s, _| s.show_import_step(),
                    ))
                    .child(spacer())
                    .child(df_button(
                        "onboard-open-workspace",
                        "Open workspace",
                        true,
                        false,
                        t,
                        |s, _| {
                            s.screen = DesktopScreen::Workspace;
                            s.sync_active_webview(None);
                        },
                    )),
            ),
    };

    let card = col()
        .key("onboarding-card")
        .w_full()
        .max_w(460.0)
        .max_h_full()
        .min_h(0.0)
        .px(22.0)
        .py(20.0)
        .radius(RADIUS_LG)
        .fill(t.surface)
        .border(1.0, t.divider)
        .shadow(6.0, 20.0, t.shadow_color)
        .child(step_bar)
        .child(step_content);

    col()
        .key("onboarding-screen")
        .w_full()
        .h_full()
        .fill(t.bg)
        .center()
        .px(16.0)
        .py(16.0)
        .child(card)
}

/// Multi-instance Menu Bar / System Tray Popover surface (`TrayPopover.tsx` parity).
pub fn tray_popover_screen(s: &AppState, t: &StudioTheme) -> El {
    let active_id = s.registry.active_instance_id.as_deref();
    let mut pop = col()
        .key("tray-popover")
        .role("dialog")
        .label("Open Artifacts menu bar")
        .w(320.0)
        .radius(RADIUS_POPOVER)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(8.0, 22.0, t.shadow_color)
        .child(
            row()
                .w_full()
                .px(12.0)
                .py(10.0)
                .items_center()
                .gap(8.0)
                .child(oa_brand_mark(15.0, t))
                .child(text("Open Artifacts").font(fonts::SM_SEMI).color(t.text))
                .child(spacer())
                .child(
                    row()
                        .h(18.0)
                        .px(6.0)
                        .gap(4.0)
                        .items_center()
                        .radius(RADIUS_SM)
                        .fill(t.success_soft)
                        .child(el().size(5.0, 5.0).radius(2.5).fill(t.success))
                        .child(text("Synced").font(fonts::XS_MEDIUM).color(t.success)),
                ),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());

    let mut list = col().w_full().padding(6.0).gap(2.0);
    if s.pending_decisions > 0 {
        list = list
            .child(
                row()
                    .w_full()
                    .px(8.0)
                    .py(7.0)
                    .items_center()
                    .radius(RADIUS_MD)
                    .fill(t.accent_soft)
                    .child(
                        text(format!("{} items need your answer", s.pending_decisions))
                            .font(fonts::XS_SEMI)
                            .color(t.accent_fg),
                    )
                    .child(spacer())
                    .child(text("Open").font(fonts::XS_MEDIUM).color(t.accent_fg)),
            )
            .child(el().w_full().h(1.0).fill(t.divider).my(4.0).a11y_hidden());
    }

    list = list.child(
        text("Desktop status")
            .font(fonts::XS_MEDIUM)
            .color(t.text_muted)
            .px(8.0)
            .py(3.0),
    );
    for (idx, inst) in s.registry.instances.iter().enumerate() {
        let is_current = Some(inst.instance_id.as_str()) == active_id;
        let folder_count = s.folder_count_for_instance(&inst.instance_id);
        let sync_label = if inst.status != InstanceConnectionStatus::Connected {
            "Sync paused".to_owned()
        } else {
            format!(
                "{folder_count} {}",
                if folder_count == 1 {
                    "synced folder"
                } else {
                    "synced folders"
                }
            )
        };
        let helper_label = if inst.status == InstanceConnectionStatus::Connected {
            "Helper connected"
        } else {
            "Helper paused"
        };
        let sw_id = inst.instance_id.clone();
        list = list.child(
            row()
                .key(format!("tray-inst-{}", inst.instance_id))
                .role("button")
                .label(inst.host())
                .focusable(true)
                .w_full()
                .px(8.0)
                .py(7.0)
                .gap(9.0)
                .items_center()
                .radius(RADIUS_MD)
                .hover(t.sunken)
                .on_press(move |s: &mut AppState| s.switch_instance(&sw_id))
                .child(instance_mark(&inst.label, idx, false))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(1.0)
                        .child(
                            text(if is_current {
                                format!("{} · Current", inst.label)
                            } else {
                                inst.label.clone()
                            })
                            .font(fonts::XS_SEMI)
                            .color(t.text),
                        )
                        .child(text(inst.host()).font(fonts::XS).color(t.text_muted))
                        .child(
                            text(format!("● {helper_label} · {sync_label}"))
                                .font(fonts::XS)
                                .color(if inst.status == InstanceConnectionStatus::Connected {
                                    t.success_fg
                                } else {
                                    t.warning
                                }),
                        ),
                ),
        );
    }

    list = list
        .child(el().w_full().h(1.0).fill(t.divider).my(4.0).a11y_hidden())
        .child(tray_action_row(
            "tray-open",
            "Open Workspace",
            None,
            t,
            |s, _| {
                s.screen = DesktopScreen::Workspace;
            },
        ))
        .child(tray_action_row(
            "tray-quick-open",
            "Quick Open",
            Some("⌘K"),
            t,
            |s, _| {
                s.screen = DesktopScreen::Workspace;
                s.open_quick_open();
            },
        ))
        .child(tray_action_row(
            "tray-settings",
            "Settings…",
            Some("⌘,"),
            t,
            |s, _| {
                s.screen = DesktopScreen::Settings;
            },
        ))
        .child(el().w_full().h(1.0).fill(t.divider).my(4.0).a11y_hidden())
        .child(tray_action_row(
            "tray-quit",
            "Quit Open Artifacts",
            Some("⌘Q"),
            t,
            crate::desktop::request_quit,
        ));

    pop = pop.child(list);

    col()
        .key("tray-preview-screen")
        .w_full()
        .h_full()
        .fill(t.bg)
        .center()
        .child(pop)
}

fn tray_action_row(
    key: &'static str,
    label: &'static str,
    shortcut: Option<&'static str>,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut r = row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .w_full()
        .h(28.0)
        .px(8.0)
        .items_center()
        .radius(RADIUS_MD)
        .hover(t.sunken)
        .on_press(on_press)
        .child(text(label).font(fonts::SM).color(t.text))
        .child(spacer());
    if let Some(kbd) = shortcut {
        r = r.child(text(kbd).font(fonts::MONO_XS).color(t.text_muted));
    }
    r
}
