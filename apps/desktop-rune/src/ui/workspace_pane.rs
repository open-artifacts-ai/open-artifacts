//! Workspace content host: mounts Rune's [`El::native_view`] container for the active
//! instance's isolated OS webview, enforces overlay suppression so native webviews never
//! bleed above modals/popovers, and renders Tab Load Failed recovery cards.

use rune::{Cx, El, ScrollSpec, col, el, row, spacer, text};

use crate::state::AppState;
use crate::tabs::DesktopTab;
use crate::theme::{RADIUS_LG, RADIUS_MD, RADIUS_SM, StudioTheme, fonts};
use crate::ui::instances_ui::{ButtonVariant, studio_button};

pub fn workspace_pane_view(s: &AppState, cx: &Cx<AppState>, t: &StudioTheme) -> El {
    let wk = cx.window_key();
    let active_tab = s.tabs_for_window(wk).map(|tm| tm.active_tab());
    if let Some(tab) = active_tab
        && tab.load_failed()
    {
        return tab_failed_card(tab, t);
    }

    let inst = s.window_instance(wk);
    let slot = s.webview_for_window(wk);
    let webview_visible = s.webview_visible_for_window(wk);
    let compact = cx.window_width() < 760.0;

    let host_name = inst.map_or_else(|| "open-artifacts.app".into(), |i| i.host());
    let instance_label = inst.map_or_else(|| "Workspace".into(), |i| i.label.clone());
    let tab_title = active_tab.map_or_else(|| "Workspace".into(), |tab| tab.title.clone());
    let tab_url = active_tab.map_or_else(|| slot.active_url.clone(), |tab| tab.url.clone());
    let sandbox_origin = slot
        .sandbox_iframe_origin
        .as_deref()
        .unwrap_or("https://hq.open-artifacts.page");

    let mut content = col()
        .key("workspace-pane")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.surface);

    // Mount Rune's `El::native_view` slot ONLY when no modal/popover covers the workspace.
    // In live desktop runs (macOS WKWebView / Windows WebView2 / Linux X11/Wayland), this
    // container hosts the native OS webview; Rune automatically synchronizes geometry,
    // clips, and hides it when overlays open.
    let mut slot_host = col()
        .key("oa-webview-slot")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.surface)
        .padding(if compact { 14.0 } else { 24.0 })
        .gap(if compact { 12.0 } else { 16.0 });

    if compact {
        slot_host = slot_host.scroll(ScrollSpec::default());
    }

    if webview_visible {
        slot_host = slot_host.native_view(&slot.native_view);
    }

    let action_buttons = row()
        .gap(6.0)
        .child(studio_button(
            "btn-find-trigger",
            "Find  ⌘F",
            ButtonVariant::Default,
            false,
            t,
            |s, _| s.toggle_find_bar(),
        ))
        .child(studio_button(
            "btn-open-secondary-win",
            "Split Window",
            ButtonVariant::Default,
            false,
            t,
            |s, tx| {
                let target = s
                    .registry
                    .instances
                    .get(1)
                    .or_else(|| s.registry.instances.first())
                    .map(|i| i.instance_id.clone());
                if let Some(id) = target {
                    s.open_instance_in_secondary_window(&id, tx);
                }
            },
        ));

    // Header strip showing active document & strict sandbox boundary metadata
    let doc_header = if compact {
        col()
            .w_full()
            .gap(8.0)
            .child(
                col()
                    .w_full()
                    .gap(4.0)
                    .child(
                        text(tab_title)
                            .font(fonts::LG_SEMI)
                            .color(t.text)
                            .truncate(),
                    )
                    .child(badge_chip(
                        format!("{} · {}", instance_label, host_name),
                        t.accent_soft,
                        t.accent_fg,
                    ))
                    .child(
                        text(tab_url)
                            .font(fonts::MONO_XS)
                            .color(t.text_muted)
                            .truncate(),
                    ),
            )
            .child(action_buttons)
    } else {
        row()
            .w_full()
            .items_center()
            .gap(10.0)
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(3.0)
                    .child(
                        row()
                            .items_center()
                            .gap(8.0)
                            .child(
                                text(tab_title)
                                    .font(fonts::XL_SEMI)
                                    .color(t.text)
                                    .truncate(),
                            )
                            .child(badge_chip(
                                format!("{} · {}", instance_label, host_name),
                                t.accent_soft,
                                t.accent_fg,
                            )),
                    )
                    .child(
                        text(tab_url)
                            .font(fonts::MONO_SM)
                            .color(t.text_muted)
                            .truncate(),
                    ),
            )
            .child(action_buttons)
    };

    let sandbox_header = if compact {
        col()
            .w_full()
            .gap(6.0)
            .child(
                text("SANDBOXED ARTIFACT FRAME")
                    .font(fonts::MONO_XS)
                    .color(t.text_muted),
            )
            .child(badge_chip(
                format!("Opaque: {sandbox_origin}"),
                t.success_soft,
                t.success,
            ))
            .child(badge_chip(
                if webview_visible {
                    "NativeView Mounted"
                } else {
                    "NativeView Suppressed"
                },
                if webview_visible {
                    t.surface
                } else {
                    t.warning_soft
                },
                if webview_visible { t.text_2 } else { t.warning },
            ))
    } else {
        row()
            .w_full()
            .items_center()
            .gap(8.0)
            .child(
                text("SANDBOXED ARTIFACT FRAME")
                    .font(fonts::MONO_XS)
                    .color(t.text_muted),
            )
            .child(badge_chip(
                format!("Opaque Origin: {sandbox_origin}"),
                t.success_soft,
                t.success,
            ))
            .child(spacer())
            .child(badge_chip(
                if webview_visible {
                    "NativeView Mounted"
                } else {
                    "NativeView Suppressed (Overlay Active)"
                },
                if webview_visible {
                    t.surface
                } else {
                    t.warning_soft
                },
                if webview_visible { t.text_2 } else { t.warning },
            ))
    };

    let partition_card = security_card(
        "Isolated Session Partition",
        &slot.active_partition,
        &[
            ("Driver", slot.driver.display_name().to_owned()),
            ("Store UUID", slot.active_storage_uuid.clone()),
            (
                "Workspace Bridge",
                "Main-frame only · zero preload in *.open-artifacts.page".into(),
            ),
            (
                "Permissions",
                "Deny-all (main-frame fullscreen + clipboard-write only)".into(),
            ),
        ],
        compact,
        t,
    );
    let invariants_card = security_card(
        "Navigation & Runtime Invariants",
        &slot.last_policy_event,
        &[
            (
                "CSP Content Host",
                slot.allowed_content_origins
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "none".into()),
            ),
            (
                "Blocked Nav Attempts",
                slot.blocked_navigation_count.to_string(),
            ),
            (
                "oa-bus Daemon",
                format!(
                    "{} · {} live agents",
                    s.bus_supervisor.state.pill_label(),
                    s.bus_status.live_agent_count
                ),
            ),
            (
                "Window Mode",
                if AppState::is_secondary_window(wk) {
                    "Secondary Pinned Instance Window".into()
                } else {
                    "Primary Multi-Instance Shell".into()
                },
            ),
        ],
        compact,
        t,
    );

    let cards_layout = if compact {
        col()
            .w_full()
            .gap(10.0)
            .child(partition_card)
            .child(invariants_card)
    } else {
        row()
            .w_full()
            .grow(1.0)
            .gap(14.0)
            .child(partition_card)
            .child(invariants_card)
    };

    // Embedded WebView + Sandbox Isolation Preview
    let mut sandbox_card = col()
        .key("sandbox-artifact-preview")
        .w_full()
        .min_h(260.0)
        .radius(RADIUS_LG)
        .fill(t.bg)
        .border(1.0, t.divider)
        .padding(if compact { 12.0 } else { 18.0 })
        .gap(if compact { 10.0 } else { 14.0 })
        .child(sandbox_header)
        .child(cards_layout)
        .child(
            row()
                .w_full()
                .px(12.0)
                .py(9.0)
                .radius(RADIUS_MD)
                .fill(t.surface)
                .border(1.0, t.divider)
                .items_center()
                .gap(10.0)
                .child(el().size(7.0, 7.0).radius(3.5).fill(t.accent))
                .child(
                    text(s.status_line.as_str())
                        .font(fonts::XS)
                        .color(t.text_2)
                        .grow(1.0)
                        .truncate(),
                )
                .child(
                    text(if compact {
                        "Rune · P1"
                    } else {
                        "Rune GPU Shell · Phase 1"
                    })
                    .font(fonts::MONO_XS)
                    .color(t.text_muted),
                ),
        );
    if !compact {
        sandbox_card = sandbox_card.grow(1.0);
    }

    slot_host = slot_host.child(doc_header).child(sandbox_card);
    content = content.child(slot_host);
    content
}

fn security_card(
    title: &str,
    subtitle: &str,
    rows: &[(&str, String)],
    compact: bool,
    t: &StudioTheme,
) -> El {
    let mut card = col()
        .w_full()
        .min_w(0.0)
        .padding(if compact { 12.0 } else { 14.0 })
        .gap(8.0)
        .radius(RADIUS_MD)
        .fill(t.surface)
        .border(1.0, t.divider)
        .child(text(title).font(fonts::SM_SEMI).color(t.text).truncate())
        .child(
            text(subtitle)
                .font(fonts::MONO_XS)
                .color(t.accent_fg)
                .truncate(),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
    if !compact {
        card = card.grow(1.0);
    }

    for (k, v) in rows {
        if compact {
            card = card.child(
                col()
                    .w_full()
                    .gap(2.0)
                    .child(text(*k).font(fonts::XS_MEDIUM).color(t.text_muted))
                    .child(text(v.as_str()).font(fonts::XS).color(t.text).wrap()),
            );
        } else {
            card = card.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .items_center()
                    .child(text(*k).font(fonts::XS_MEDIUM).color(t.text_muted).w(128.0))
                    .child(
                        text(v.as_str())
                            .font(fonts::XS)
                            .color(t.text)
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
    }
    card
}

fn badge_chip(label: impl Into<String>, bg: rune::Color, fg: rune::Color) -> El {
    row()
        .h(20.0)
        .px(7.0)
        .max_w(320.0)
        .items_center()
        .radius(RADIUS_SM)
        .fill(bg)
        .child(text(label.into()).font(fonts::MONO_XS).color(fg).truncate())
}

fn tab_failed_card(tab: &DesktopTab, t: &StudioTheme) -> El {
    let err = tab.load_error.as_ref();
    let code = err.map_or("ERR_FAILED", |e| e.code.as_str());
    let url = err.map_or(tab.url.as_str(), |e| e.url.as_str());
    let retry_id = tab.id.clone();
    let close_id = tab.id.clone();

    col()
        .key("tab-failed-card")
        .w_full()
        .grow(1.0)
        .fill(t.bg)
        .center()
        .child(
            col()
                .w(420.0)
                .padding(24.0)
                .gap(10.0)
                .radius(RADIUS_LG)
                .fill(t.surface)
                .border(1.0, t.border)
                .shadow(6.0, 18.0, t.shadow_color)
                .child(
                    text("This page couldn't be loaded")
                        .font(fonts::LG_SEMI)
                        .color(t.text),
                )
                .child(
                    text(format!("{} · {}", url, code))
                        .font(fonts::MONO_XS)
                        .color(t.danger)
                        .wrap(),
                )
                .child(
                    text("Check your network connection or try reloading this tab.")
                        .font(fonts::SM)
                        .color(t.text_muted)
                        .wrap(),
                )
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .pt(6.0)
                        .child(studio_button(
                            "tab-failed-retry",
                            "Try again",
                            ButtonVariant::Primary,
                            false,
                            t,
                            move |s, tx| {
                                if let Some(tm) = s.tabs_for_window_mut(tx.window_key()) {
                                    tm.set_tab_load_failure(&retry_id, None);
                                }
                            },
                        ))
                        .child(studio_button(
                            "tab-failed-close",
                            "Close tab",
                            ButtonVariant::Default,
                            tab.pinned,
                            t,
                            move |s, tx| s.close_tab(tx.window_key(), &close_id),
                        )),
                ),
        )
}
