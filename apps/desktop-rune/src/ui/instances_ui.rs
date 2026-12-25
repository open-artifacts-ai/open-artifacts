//! Multi-instance UI surfaces ported from DoR `rJwehZ6LbdAZFoKF` (#4283 / #5855) and
//! Appearance (`Startup & tray`) DoR `ptkRGfquFipTixGP` (#4657 / #5888):
//! - `InstanceSwitcherPopover`: anchored dropdown with full hostnames, current check,
//!   open-in-new-window trigger, `Add instance`, and `Manage instances`.
//! - `SettingsView`: `Instances`, `AI apps` (per-instance access grants), `Synced folders`
//!   (`<host> / <displayName>`), and `Startup & tray` (Appearance picker, login & tray toggles).
//! - `InstanceDialog`: `Add instance`, `Manage`, `Sign out`, `Remove` (pending-changes guard!),
//!   and `AI app instance access` checkboxes.

use rune::{
    Align, Color, El, Icon, ScrollSpec, Side, Tx, col, el, icon, row, spacer, text, text_input,
};

use crate::instances::{InstanceConnectionStatus, InstanceRecord};
use crate::state::{
    AppState, DesktopScreen, InstanceDialogMode, SettingsSection, SyncedFolderInfo,
};
use crate::theme::{
    RADIUS_LG, RADIUS_MD, RADIUS_MODAL, RADIUS_POPOVER, StudioTheme, ThemePreference, fonts,
};
use crate::ui::titlebar::instance_mark;

fn status_badge(status: InstanceConnectionStatus, t: &StudioTheme) -> El {
    let color = match status {
        InstanceConnectionStatus::Connected => t.success_fg,
        InstanceConnectionStatus::Paused | InstanceConnectionStatus::NeedsSignin => t.warning,
    };
    text(format!("● {}", status.label()))
        .font(fonts::XS)
        .color(color)
}

pub fn studio_button(
    key: impl Into<String>,
    label: impl Into<String>,
    variant: ButtonVariant,
    disabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let key_str: String = key.into();
    let label_str: String = label.into();
    let (bg, fg, border, hover_bg) = match variant {
        ButtonVariant::Default => (t.surface, t.text, t.border, t.surface_2),
        ButtonVariant::Primary => (t.accent, t.accent_text, Color::TRANSPARENT, t.accent_fg),
        ButtonVariant::Danger => (t.surface, t.danger, t.danger.alpha(0.45), t.danger_soft),
    };
    let mut btn = row()
        .key(key_str)
        .role("button")
        .label(label_str.as_str())
        .h(28.0)
        .px(10.0)
        .center()
        .radius(RADIUS_MD)
        .fill(bg)
        .border(1.0, border)
        .opacity(if disabled { 0.55 } else { 1.0 })
        .child(
            text(label_str)
                .font(if variant == ButtonVariant::Primary {
                    fonts::SM_SEMI
                } else {
                    fonts::SM_MEDIUM
                })
                .color(fg)
                .a11y_hidden(),
        );
    if !disabled {
        btn = btn.focusable(true).hover(hover_bg).on_press(on_press);
    }
    btn
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ButtonVariant {
    Default,
    Primary,
    Danger,
}

/// Anchored Instance Switcher Popover beneath `#oa-instance-switch`.
pub fn instance_switcher_popover(s: &AppState, t: &StudioTheme) -> El {
    let active_id = s.registry.active_instance_id.as_deref();
    let mut body = col()
        .key("oa-instance-popover")
        .role("dialog")
        .label("Switch instance")
        .on_escape(|s: &mut AppState, _| {
            s.instance_menu_open = false;
        })
        .w(348.0)
        .padding(6.0)
        .gap(2.0)
        .radius(RADIUS_POPOVER)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(6.0, 18.0, t.shadow_color)
        .anchored("oa-instance-switch", Side::Bottom, Align::Start, 4.0)
        .child(
            text("Switch instance")
                .font(fonts::XS_MEDIUM)
                .color(t.text_muted)
                .px(9.0)
                .py(5.0),
        );

    for (idx, inst) in s.registry.instances.iter().enumerate() {
        let is_current = Some(inst.instance_id.as_str()) == active_id;
        let switch_id = inst.instance_id.clone();
        let win_id = inst.instance_id.clone();

        let title_row = row()
            .items_center()
            .gap(6.0)
            .child(text(inst.label.as_str()).font(fonts::SM_SEMI).color(t.text))
            .child(if is_current {
                text("✓").font(fonts::XS_SEMI).color(t.accent_fg)
            } else {
                el().size(0.0, 0.0)
            });

        let pick_btn = row()
            .key(format!("inst-pick-{}", inst.instance_id))
            .role("button")
            .label(format!("Switch to {} ({})", inst.label, inst.host()))
            .focusable(true)
            .grow(1.0)
            .min_w(0.0)
            .px(7.0)
            .py(8.0)
            .gap(10.0)
            .items_center()
            .radius(RADIUS_MD)
            .hover(t.accent_soft)
            .on_press(move |s: &mut AppState| {
                s.switch_instance(&switch_id);
            })
            .child(instance_mark(&inst.label, idx, false))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(2.0)
                    .child(title_row)
                    .child(text(inst.host()).font(fonts::XS).color(t.text_muted))
                    .child(status_badge(inst.status, t)),
            );

        let open_win_btn = el()
            .key(format!("inst-open-win-{}", inst.instance_id))
            .role("button")
            .label(format!("Open {} in new window", inst.host()))
            .focusable(true)
            .size(28.0, 28.0)
            .radius(RADIUS_MD)
            .center()
            .hover(t.surface_2)
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                s.open_instance_in_secondary_window(&win_id, tx);
            })
            .child(text("↗").font(fonts::SM).color(t.text_2).a11y_hidden());

        body = body.child(
            row()
                .w_full()
                .items_center()
                .gap(2.0)
                .child(pick_btn)
                .child(open_win_btn),
        );
    }

    body = body
        .child(el().w_full().h(1.0).fill(t.divider).my(4.0).a11y_hidden())
        .child(
            row()
                .key("inst-pop-add")
                .role("button")
                .label("Add instance")
                .focusable(true)
                .w_full()
                .h(30.0)
                .px(9.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_MD)
                .hover(t.accent_soft)
                .on_press(|s: &mut AppState| s.open_add_instance_dialog())
                .child(text("+").font(fonts::MD_SEMI).color(t.text_2))
                .child(text("Add instance").font(fonts::SM).color(t.text)),
        )
        .child(
            row()
                .key("inst-pop-manage")
                .role("button")
                .label("Manage instances")
                .focusable(true)
                .w_full()
                .h(30.0)
                .px(9.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_MD)
                .hover(t.accent_soft)
                .on_press(|s: &mut AppState| {
                    s.dismiss_popovers();
                    s.screen = DesktopScreen::Settings;
                    s.settings_section = SettingsSection::Instances;
                })
                .child(text("⚙").font(fonts::SM).color(t.text_2))
                .child(text("Manage instances").font(fonts::SM).color(t.text)),
        );

    body
}

/// Full Settings view with `Instances`, `AI apps`, `Synced folders`, and `General` sections.
pub fn settings_view(s: &AppState, narrow: bool, t: &StudioTheme) -> El {
    let nav_items = [
        (
            SettingsSection::Instances,
            "Instances",
            "nav-settings-instances",
        ),
        (SettingsSection::AiApps, "AI apps", "nav-settings-ai-apps"),
        (
            SettingsSection::SyncedFolders,
            "Synced folders",
            "nav-settings-folders",
        ),
        (
            SettingsSection::StartupAndTray,
            "Startup & tray",
            "nav-settings-startup",
        ),
    ];

    let mut nav = if narrow {
        row().w_full().flex_wrap().padding(8.0)
    } else {
        col().w(196.0).h_full().padding(14.0)
    }
    .key("settings-nav")
    .gap(4.0)
    .fill(t.chrome);
    if !narrow {
        nav = nav.child(
            text("DESKTOP SETTINGS")
                .font(fonts::MONO_XS)
                .color(t.text_muted)
                .px(8.0)
                .py(6.0),
        );
    }

    for (section, label, key) in nav_items {
        let active = s.settings_section == section;
        let mut item = row();
        if !narrow {
            item = item.w_full();
        }
        nav = nav.child(
            item.key(key)
                .role("button")
                .label(label)
                .focusable(true)
                .h(30.0)
                .px(10.0)
                .items_center()
                .radius(RADIUS_MD)
                .fill(if active {
                    t.accent_soft
                } else {
                    Color::TRANSPARENT
                })
                .hover(if active { t.accent_soft } else { t.sunken })
                .on_press(move |s: &mut AppState| {
                    s.settings_section = section;
                    if section == SettingsSection::SyncedFolders {
                        s.rescan_folders();
                    }
                })
                .child(
                    text(label)
                        .font(if active { fonts::SM_SEMI } else { fonts::SM })
                        .color(if active { t.accent_fg } else { t.text_2 }),
                ),
        );
    }

    if !narrow {
        nav = nav.child(spacer());
    }
    nav = nav.child(studio_button(
        "settings-back-workspace",
        "← Back to Workspace",
        ButtonVariant::Default,
        false,
        t,
        |s, _| {
            s.screen = DesktopScreen::Workspace;
        },
    ));

    let content = match s.settings_section {
        SettingsSection::Instances => settings_instances_section(s, t),
        SettingsSection::AiApps => settings_ai_apps_section(s, t),
        SettingsSection::SyncedFolders => settings_folders_section(s, narrow, t),
        SettingsSection::StartupAndTray => settings_startup_section(s, t),
    };

    let root = if narrow { col() } else { row() };
    let divider = if narrow {
        el().w_full().h(1.0)
    } else {
        el().w(1.0).h_full()
    };
    let mut content_pane = col().grow(1.0).min_w(0.0).min_h(0.0);
    if !narrow {
        content_pane = content_pane.h_full();
    }
    root.key("settings-root")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg)
        .child(nav)
        .child(divider.fill(t.divider).a11y_hidden())
        .child(
            content_pane
                .scroll(ScrollSpec::default())
                .padding(if narrow { 14.0 } else { 24.0 })
                .child(col().w_full().max_w(680.0).gap(14.0).child(content)),
        )
}

fn settings_instances_section(s: &AppState, t: &StudioTheme) -> El {
    let active_id = s.registry.active_instance_id.as_deref();
    let mut section = col()
        .key("settings-instances-section")
        .w_full()
        .gap(12.0)
        .child(text("Instances").font(fonts::XL_SEMI).color(t.text))
        .child(
            text("Switch here or use the title bar. Other instances stay connected.")
                .font(fonts::SM)
                .color(t.text_muted),
        );

    if let Some(notice) = &s.settings_notice {
        section = section.child(
            row()
                .key("settings-notice")
                .role("status")
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(RADIUS_LG)
                .fill(t.accent_soft)
                .child(
                    text(notice.as_str())
                        .font(fonts::SM)
                        .color(t.accent_fg)
                        .wrap(),
                ),
        );
    }

    let mut card = col()
        .w_full()
        .radius(9.0)
        .fill(t.surface)
        .border(1.0, t.divider);

    if s.registry.instances.is_empty() {
        card = card.child(
            col().padding(15.0).gap(4.0).child(
                text("No instances connected")
                    .font(fonts::SM_SEMI)
                    .color(t.text),
            ),
        );
    } else {
        for (idx, inst) in s.registry.instances.iter().enumerate() {
            if idx > 0 {
                card = card.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
            }
            let is_current = Some(inst.instance_id.as_str()) == active_id;
            let switch_id = inst.instance_id.clone();
            let reconnect_id = inst.instance_id.clone();
            let manage_id = inst.instance_id.clone();

            let mut actions = row().items_center().gap(8.0);
            if inst.status != InstanceConnectionStatus::Connected {
                let btn_label = if inst.status == InstanceConnectionStatus::Paused {
                    "Reconnect"
                } else {
                    "Sign in"
                };
                actions = actions.child(studio_button(
                    format!("inst-reconnect-{}", inst.instance_id),
                    btn_label,
                    ButtonVariant::Default,
                    false,
                    t,
                    move |s, _| s.reconnect_instance(&reconnect_id),
                ));
            } else if !is_current {
                actions = actions.child(studio_button(
                    format!("inst-switch-{}", inst.instance_id),
                    "Switch",
                    ButtonVariant::Default,
                    false,
                    t,
                    move |s, _| s.switch_instance(&switch_id),
                ));
            }
            actions = actions.child(studio_button(
                format!("inst-manage-{}", inst.instance_id),
                "Manage",
                ButtonVariant::Default,
                false,
                t,
                move |s, _| {
                    s.dialog_error = None;
                    s.instance_dialog = Some(InstanceDialogMode::Manage {
                        instance_id: manage_id.clone(),
                    });
                },
            ));

            let title_text = if is_current {
                format!("{} · Current", inst.label)
            } else {
                inst.label.clone()
            };

            card = card.child(
                row()
                    .key(format!("settings-inst-row-{}", inst.instance_id))
                    .w_full()
                    .px(15.0)
                    .py(13.0)
                    .gap(12.0)
                    .items_center()
                    .child(instance_mark(&inst.label, idx, false))
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(text(title_text).font(fonts::SM_SEMI).color(t.text))
                            .child(text(inst.host()).font(fonts::XS).color(t.text_muted))
                            .child(status_badge(inst.status, t)),
                    )
                    .child(actions),
            );
        }
    }

    section.child(card).child(row().child(studio_button(
        "settings-add-instance",
        "Add instance",
        ButtonVariant::Primary,
        false,
        t,
        |s, _| s.open_add_instance_dialog(),
    )))
}

fn settings_ai_apps_section(s: &AppState, t: &StudioTheme) -> El {
    let section = col()
        .key("settings-ai-apps-section")
        .w_full()
        .gap(12.0)
        .child(text("AI apps").font(fonts::XL_SEMI).color(t.text))
        .child(
            text("Choose which connected instances each AI app can access. Newly added instances start unchecked.")
                .font(fonts::SM)
                .color(t.text_muted)
                .wrap(),
        );

    let mut card = col()
        .w_full()
        .radius(9.0)
        .fill(t.surface)
        .border(1.0, t.divider);

    for (idx, conn) in s.connectors.iter().enumerate() {
        if idx > 0 {
            card = card.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
        }
        let granted = s
            .registry
            .connector_grants
            .get(&conn.id)
            .map_or(0, Vec::len);
        let cid = conn.id.clone();
        card = card.child(
            row()
                .w_full()
                .px(15.0)
                .py(12.0)
                .gap(12.0)
                .items_center()
                .child(
                    col()
                        .grow(1.0)
                        .gap(2.0)
                        .child(
                            text(conn.display_name.as_str())
                                .font(fonts::SM_SEMI)
                                .color(t.text),
                        )
                        .child(
                            text(format!(
                                "{} · {} {}",
                                conn.category,
                                granted,
                                if granted == 1 {
                                    "instance"
                                } else {
                                    "instances"
                                }
                            ))
                            .font(fonts::XS)
                            .color(t.text_muted),
                        ),
                )
                .child(studio_button(
                    format!("conn-access-{}", conn.id),
                    "Instance access",
                    ButtonVariant::Default,
                    false,
                    t,
                    move |s, _| {
                        s.dialog_error = None;
                        s.instance_dialog = Some(InstanceDialogMode::ConnectorGrants {
                            connector_id: cid.clone(),
                        });
                    },
                )),
        );
    }

    section.child(card)
}

fn settings_folders_section(s: &AppState, narrow: bool, t: &StudioTheme) -> El {
    let mut section = col()
        .key("settings-folders-section")
        .w_full()
        .gap(12.0)
        .child(text("Synced folders").font(fonts::XL_SEMI).color(t.text))
        .child(
            text("Each local folder syncs to one destination.")
                .font(fonts::SM)
                .color(t.text_muted)
                .wrap(),
        );

    if let Some(error) = &s.folder_error {
        section = section.child(
            text(error.as_str())
                .key("folder-error")
                .role("alert")
                .font(fonts::SM)
                .color(t.warning)
                .wrap(),
        );
    }

    let mut card = col()
        .w_full()
        .radius(9.0)
        .fill(t.surface)
        .border(1.0, t.divider);

    if s.folders.is_empty() {
        card = card.child(
            col()
                .w_full()
                .px(15.0)
                .py(12.0)
                .gap(2.0)
                .child(text("No synced folders").font(fonts::SM_SEMI).color(t.text))
                .child(
                    text("Choose a folder to keep its files up to date here.")
                        .font(fonts::XS_MEDIUM)
                        .color(t.text_muted)
                        .wrap(),
                ),
        );
    }

    for (idx, fld) in s.folders.iter().enumerate() {
        if idx > 0 {
            card = card.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
        }
        card = card.child(synced_folder_row(s, fld, narrow, t));
    }

    section.child(card).child(row().child(studio_button(
        "folders-choose",
        "Choose folder",
        ButtonVariant::Default,
        false,
        t,
        |s, tx| s.pick_synced_folder(tx),
    )))
}

fn synced_folder_row(s: &AppState, fld: &SyncedFolderInfo, narrow: bool, t: &StudioTheme) -> El {
    let status = if fld.paused {
        "Paused"
    } else if fld.error.is_some() {
        "Error"
    } else if fld.pending_changes > 0 {
        "Pending"
    } else {
        "Synced"
    };
    let mut detail = format!("{status} · {} files", fld.file_count);
    if fld.pending_changes > 0 {
        detail.push_str(&format!(" · {} pending", fld.pending_changes));
    }
    if fld.conflict_count > 0 {
        let noun = if fld.conflict_count == 1 {
            "conflict"
        } else {
            "conflicts"
        };
        detail.push_str(&format!(" · {} {noun}", fld.conflict_count));
    }
    let attention =
        fld.paused || fld.error.is_some() || fld.pending_changes > 0 || fld.conflict_count > 0;

    let mut info = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .child(
            text(format!("{} / {}", fld.instance_host, fld.display_name))
                .font(fonts::SM_SEMI)
                .color(t.text)
                .wrap(),
        )
        .child(
            text(fld.root_path.as_str())
                .font(fonts::MONO_XS)
                .color(t.text_muted)
                .wrap(),
        )
        .child(
            text(detail)
                .font(fonts::XS_MEDIUM)
                .color(if attention { t.warning } else { t.success_fg })
                .wrap(),
        );
    if let Some(error) = &fld.error {
        info = info.child(
            text(error.as_str())
                .font(fonts::XS_MEDIUM)
                .color(t.text_muted)
                .wrap(),
        );
    }
    let confirming = s.folder_remove_confirm.as_deref() == Some(fld.folder_id.as_str());
    if confirming {
        info = info.child(
            text("Pending changes will not be uploaded. Files stay on this computer.")
                .font(fonts::XS_MEDIUM)
                .color(t.warning)
                .wrap(),
        );
    }

    let id = fld.folder_id.clone();
    let paused = fld.paused;
    let mut actions = row().gap(8.0).child(studio_button(
        format!("folder-pause-{id}"),
        if paused { "Resume" } else { "Pause" },
        ButtonVariant::Default,
        false,
        t,
        {
            let id = id.clone();
            move |s, _| s.set_folder_paused(&id, !paused)
        },
    ));
    if !paused {
        actions = actions.child(studio_button(
            format!("folder-sync-{id}"),
            "Sync now",
            ButtonVariant::Default,
            false,
            t,
            {
                let id = id.clone();
                move |s, _| s.sync_folder_now(&id)
            },
        ));
    }
    actions = actions.child(studio_button(
        format!("folder-remove-{id}"),
        if confirming {
            "Confirm remove"
        } else {
            "Remove"
        },
        ButtonVariant::Danger,
        false,
        t,
        move |s, _| s.remove_folder(&id),
    ));

    let body = if narrow {
        col().gap(10.0).child(info).child(actions)
    } else {
        row().gap(12.0).items_center().child(info).child(actions)
    };
    body.w_full().px(15.0).py(12.0)
}

static ICON_APPEARANCE_SYSTEM: Icon = Icon {
    name: "oa-appearance-system",
    view: 24.0,
    body: r#"<rect x="3" y="4" width="18" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 17v4M8 21h8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

static ICON_APPEARANCE_LIGHT: Icon = Icon {
    name: "oa-appearance-light",
    view: 24.0,
    body: r#"<circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 2v2M12 20v2m-7.07-17.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41m12.73-12.73-1.41 1.41" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

static ICON_APPEARANCE_DARK: Icon = Icon {
    name: "oa-appearance-dark",
    view: 24.0,
    body: r#"<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

fn appearance_icon(choice: ThemePreference, color: Color) -> El {
    let glyph = match choice {
        ThemePreference::System => &ICON_APPEARANCE_SYSTEM,
        ThemePreference::Light => &ICON_APPEARANCE_LIGHT,
        ThemePreference::Dark => &ICON_APPEARANCE_DARK,
    };
    icon(glyph, 14.0).color(color).a11y_hidden()
}

/// 28x16 pill switch ported from `.dsetup .switch` (`connector-setup.css:126-156`).
fn studio_switch(
    key: &'static str,
    label: &'static str,
    checked: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut track = row()
        .key(key)
        .role("switch")
        .label(label)
        .checked(checked)
        .focusable(true)
        .size(28.0, 16.0)
        .px(2.0)
        .items_center()
        .radius(999.0)
        .fill(if checked { t.text } else { t.surface })
        .border(1.0, if checked { t.text } else { t.border_strong })
        .on_press(on_press);
    if checked {
        track = track.child(spacer());
    }
    track.child(
        el().size(10.0, 10.0)
            .radius(5.0)
            .fill(if checked { t.surface } else { t.text_muted })
            .a11y_hidden(),
    )
}

/// `Startup & tray` section ported 1:1 from shipped Electron `SettingsView.tsx:631-725`
/// and `settings.css:267-324` (`#4657` / `#5888`, DoR `ptkRGfquFipTixGP`).
fn settings_startup_section(s: &AppState, t: &StudioTheme) -> El {
    let active_pref = s.theme_preference();
    let appearance_sub = if active_pref == ThemePreference::System {
        "Follows your system. Only on this computer."
    } else {
        "Overrides your system. Only on this computer."
    };

    let mut appearance_picker = row()
        .key("appearance-segmented-picker")
        .role("radiogroup")
        .label("Appearance")
        .padding(3.0)
        .gap(2.0)
        .radius(9.0)
        .fill(t.sunken)
        .border(1.0, t.divider);

    for choice in ThemePreference::ALL {
        let selected = active_pref == choice;
        let btn_key = format!("theme-{}", choice.as_str());
        let fg = if selected { t.text } else { t.text_2 };
        let mut option = row()
            .key(btn_key)
            .role("radio")
            .label(choice.label())
            .checked(selected)
            .focusable(true)
            .h(30.0)
            .px(10.0)
            .gap(5.0)
            .center()
            .radius(RADIUS_MD)
            .fill(if selected {
                t.surface
            } else {
                Color::TRANSPARENT
            })
            .hover(if selected { t.surface } else { t.surface_2 })
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                let _ = s.set_theme_preference_from_ui(choice, Some(tx));
            })
            .child(appearance_icon(choice, fg))
            .child(
                text(choice.label())
                    .font(if selected {
                        fonts::SM_SEMI
                    } else {
                        fonts::SM_MEDIUM
                    })
                    .color(fg)
                    .a11y_hidden(),
            );
        if selected {
            option = option.shadow(1.0, 3.0, Color::BLACK.alpha(0.14));
        }
        appearance_picker = appearance_picker.child(option);
    }

    let mut appearance_chunk = col().w_full().px(15.0).py(13.0).gap(10.0).child(
        row()
            .w_full()
            .items_center()
            .gap(12.0)
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(2.0)
                    .child(text("Appearance").font(fonts::SM_SEMI).color(t.text))
                    .child(text(appearance_sub).font(fonts::XS).color(t.text_2).wrap()),
            )
            .child(appearance_picker),
    );

    if let Some(err) = s.theme_sync.save_error() {
        let retry_pref = s
            .theme_sync
            .failed_preference()
            .unwrap_or(ThemePreference::System);
        appearance_chunk = appearance_chunk.child(
            row()
                .key("appearance-save-error")
                .role("alert")
                .w_full()
                .gap(10.0)
                .items_center()
                .child(text(err).font(fonts::SM).color(t.danger).grow(1.0).wrap())
                .child(
                    row()
                        .key("appearance-retry")
                        .role("button")
                        .label("Retry")
                        .focusable(true)
                        .px(5.0)
                        .py(4.0)
                        .radius(RADIUS_MD)
                        .hover(t.surface_2)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            let _ = s.set_theme_preference_from_ui(retry_pref, Some(tx));
                        })
                        .child(
                            text("Retry")
                                .font(fonts::SM_SEMI)
                                .color(t.accent_fg)
                                .a11y_hidden(),
                        ),
                ),
        );
    }

    let tray_row_title = if cfg!(target_os = "macos") {
        "Keep running in the menu bar"
    } else {
        "Keep running in the system tray"
    };

    let card = col()
        .w_full()
        .radius(RADIUS_LG)
        .fill(t.surface)
        .border(1.0, t.divider)
        .child(appearance_chunk)
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
        .child(
            row()
                .w_full()
                .px(15.0)
                .py(13.0)
                .gap(12.0)
                .items_center()
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(
                            text("Start Open Artifacts at login")
                                .font(fonts::SM_SEMI)
                                .color(t.text),
                        )
                        .child(
                            text("Keep local folder sync and AI connections ready.")
                                .font(fonts::XS)
                                .color(t.text_2),
                        ),
                )
                .child(studio_switch(
                    "switch-start-at-login",
                    "Start at login",
                    s.start_at_login,
                    t,
                    |s, _| {
                        s.start_at_login = !s.start_at_login;
                    },
                )),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
        .child(
            row()
                .w_full()
                .px(15.0)
                .py(13.0)
                .gap(12.0)
                .items_center()
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(tray_row_title).font(fonts::SM_SEMI).color(t.text))
                        .child(
                            text("Keep syncing when you close the window.")
                                .font(fonts::XS)
                                .color(t.text_2),
                        ),
                )
                .child(studio_switch(
                    "switch-keep-running-tray",
                    "Keep running",
                    s.keep_running_in_tray,
                    t,
                    |s, _| {
                        s.keep_running_in_tray = !s.keep_running_in_tray;
                    },
                )),
        );

    col()
        .key("settings-startup-section")
        .w_full()
        .gap(6.0)
        .child(text("Startup & tray").font(fonts::LG_SEMI).color(t.text))
        .child(
            text("These settings apply to this computer.")
                .font(fonts::XS)
                .color(t.text_2)
                .mb(6.0),
        )
        .child(card)
}

/// Modal dialogs (`Add`, `Manage`, `Sign out`, `Remove`, `AI app access`).
pub fn instance_dialog_modal(s: &AppState, mode: &InstanceDialogMode, t: &StudioTheme) -> El {
    let (heading, cancel_label, body, actions) = match mode {
        InstanceDialogMode::Add => {
            let body = col()
                .w_full()
                .gap(8.0)
                .child(
                    text("Enter your Open Artifacts address.")
                        .font(fonts::SM)
                        .color(t.text_muted),
                )
                .child(
                    text_input(&s.add_address_input, fonts::SM)
                        .key("input-add-instance-origin")
                        .label("Instance address")
                        .placeholder("team.example.com", t.text_muted)
                        .color(t.text)
                        .w_full()
                        .px(9.0)
                        .py(7.0)
                        .radius(RADIUS_MD)
                        .fill(t.surface)
                        .border(1.0, t.border)
                        .on_edit(|s: &mut AppState| &mut s.add_address_input)
                        .on_submit(|s: &mut AppState, _| {
                            let _ = s.submit_add_instance();
                        }),
                )
                .child(
                    text("Label (optional)")
                        .font(fonts::XS_MEDIUM)
                        .color(t.text_2),
                )
                .child(
                    text_input(&s.add_label_input, fonts::SM)
                        .key("input-add-instance-label")
                        .label("Instance label")
                        .placeholder("Team Workspace", t.text_muted)
                        .color(t.text)
                        .w_full()
                        .px(9.0)
                        .py(7.0)
                        .radius(RADIUS_MD)
                        .fill(t.surface)
                        .border(1.0, t.border)
                        .on_edit(|s: &mut AppState| &mut s.add_label_input),
                );
            let actions = row().gap(8.0).child(studio_button(
                "dialog-add-continue",
                "Continue",
                ButtonVariant::Primary,
                false,
                t,
                |s, _| {
                    let _ = s.submit_add_instance();
                },
            ));
            ("Add instance".to_owned(), "Cancel", body, actions)
        }
        InstanceDialogMode::Manage { instance_id } => {
            let Some(target) = s.registry.get_by_id(instance_id) else {
                return el();
            };
            render_manage_dialog(s, target, t)
        }
        InstanceDialogMode::SignOut { instance_id }
        | InstanceDialogMode::Remove { instance_id } => {
            let is_remove = matches!(mode, InstanceDialogMode::Remove { .. });
            let Some(target) = s.registry.get_by_id(instance_id) else {
                return el();
            };
            let pending = s.pending_changes_for_instance(instance_id);
            let blocked = pending > 0;
            let heading = if is_remove {
                format!("Remove {}?", target.label)
            } else {
                format!("Sign out of {}?", target.label)
            };
            let detail = if blocked {
                let noun = if pending == 1 { "change" } else { "changes" };
                format!(
                    "Reconnect to sync pending edits before continuing. ({pending} pending {noun})"
                )
            } else if is_remove {
                "Clears this instance's local session, tabs, cache and sync connections. Local files and remote content stay intact.".to_owned()
            } else {
                "Pauses folder sync and AI access for this instance. Sign in again to resume."
                    .to_owned()
            };
            let body = col()
                .w_full()
                .gap(6.0)
                .child(text(target.host()).font(fonts::MONO_SM).color(t.text))
                .child(text(detail).font(fonts::SM).color(t.text_muted).wrap())
                .child(
                    text("Other instances stay connected.")
                        .font(fonts::SM)
                        .color(t.text_muted),
                );
            let tid = target.instance_id.clone();
            let actions = if blocked {
                row().gap(8.0).child(studio_button(
                    "dialog-blocked-reconnect",
                    "Reconnect",
                    ButtonVariant::Default,
                    false,
                    t,
                    move |s, _| s.reconnect_instance(&tid),
                ))
            } else {
                row().gap(8.0).child(studio_button(
                    if is_remove {
                        "dialog-confirm-remove"
                    } else {
                        "dialog-confirm-signout"
                    },
                    if is_remove {
                        "Remove instance"
                    } else {
                        "Sign out"
                    },
                    ButtonVariant::Danger,
                    false,
                    t,
                    move |s, _| {
                        if is_remove {
                            let _ = s.confirm_remove_instance(&tid);
                        } else {
                            let _ = s.confirm_sign_out_instance(&tid);
                        }
                    },
                ))
            };
            (heading, "Cancel", body, actions)
        }
        InstanceDialogMode::ConnectorGrants { connector_id } => {
            let display = s
                .connectors
                .iter()
                .find(|c| c.id == *connector_id)
                .map_or(connector_id.as_str(), |c| c.display_name.as_str());
            let mut list = col()
                .w_full()
                .radius(9.0)
                .fill(t.surface)
                .border(1.0, t.divider);
            for (idx, inst) in s.registry.instances.iter().enumerate() {
                if idx > 0 {
                    list = list.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
                }
                let checked = s
                    .registry
                    .has_connector_grant(connector_id, &inst.instance_id);
                let enabled = inst.status == InstanceConnectionStatus::Connected;
                let cid = connector_id.clone();
                let iid = inst.instance_id.clone();
                let mut r = row()
                    .key(format!("grant-row-{}-{}", connector_id, inst.instance_id))
                    .role("checkbox")
                    .label(inst.host())
                    .checked(checked)
                    .w_full()
                    .px(12.0)
                    .py(10.0)
                    .gap(10.0)
                    .items_center()
                    .opacity(if enabled { 1.0 } else { 0.5 })
                    .child(
                        el().size(16.0, 16.0)
                            .radius(4.0)
                            .fill(if checked { t.accent } else { t.surface })
                            .border(1.0, if checked { t.accent } else { t.border })
                            .center()
                            .child(if checked {
                                text("✓").font(fonts::XS_SEMI).color(t.accent_text)
                            } else {
                                el().size(0.0, 0.0)
                            }),
                    )
                    .child(
                        text(inst.host())
                            .font(fonts::SM)
                            .color(t.text)
                            .grow(1.0)
                            .truncate(),
                    )
                    .child(status_badge(inst.status, t));
                if enabled {
                    r = r
                        .focusable(true)
                        .hover(t.surface_2)
                        .on_press(move |s: &mut AppState| {
                            s.toggle_connector_grant(&cid, &iid);
                        });
                }
                list = list.child(r);
            }
            let body = col()
                .w_full()
                .gap(10.0)
                .child(
                    text("Allow this app to connect to the selected instances.")
                        .font(fonts::SM)
                        .color(t.text_muted),
                )
                .child(list);
            let actions = row().child(studio_button(
                "dialog-grants-done",
                "Done",
                ButtonVariant::Primary,
                false,
                t,
                |s, _| {
                    s.instance_dialog = None;
                },
            ));
            (display.to_owned(), "Close", body, actions)
        }
    };

    let mut modal = col()
        .key("oa-instance-modal")
        .role("dialog")
        .label(heading.as_str())
        .modal_tx(true, |s: &mut AppState, _| {
            s.instance_dialog = None;
            s.dialog_error = None;
        })
        .w(440.0)
        .padding(20.0)
        .gap(12.0)
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(10.0, 28.0, t.shadow_color)
        .child(text(heading).font(fonts::LG_SEMI).color(t.text))
        .child(body);

    if let Some(err) = &s.dialog_error {
        modal = modal.child(
            row()
                .key("dialog-error")
                .role("alert")
                .w_full()
                .px(10.0)
                .py(8.0)
                .radius(RADIUS_MD)
                .fill(t.danger_soft)
                .child(
                    text(err.as_str())
                        .font(fonts::XS_MEDIUM)
                        .color(t.danger)
                        .wrap(),
                ),
        );
    }

    modal = modal.child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(spacer())
            .child(studio_button(
                "dialog-cancel",
                cancel_label,
                ButtonVariant::Default,
                false,
                t,
                |s, _| {
                    s.instance_dialog = None;
                    s.dialog_error = None;
                },
            ))
            .child(actions),
    );

    el().key("oa-instance-modal-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(t.scrim)
        .center()
        .child(modal)
}

fn render_manage_dialog(
    s: &AppState,
    target: &InstanceRecord,
    t: &StudioTheme,
) -> (String, &'static str, El, El) {
    let folders = s.folder_count_for_instance(&target.instance_id);
    let apps = s
        .registry
        .connector_ids_for_instance(&target.instance_id)
        .len();
    let tid_rm = target.instance_id.clone();
    let tid_out = target.instance_id.clone();
    let tid_in = target.instance_id.clone();
    let tid_win = target.instance_id.clone();

    let body = col()
        .w_full()
        .gap(6.0)
        .child(text(target.host()).font(fonts::MONO_SM).color(t.text))
        .child(
            row()
                .items_center()
                .gap(6.0)
                .child(status_badge(target.status, t))
                .child(
                    text(format!(
                        "· {folders} {} · {apps} {}",
                        if folders == 1 { "folder" } else { "folders" },
                        if apps == 1 { "AI app" } else { "AI apps" }
                    ))
                    .font(fonts::XS)
                    .color(t.text_muted),
                ),
        );

    let mut actions = row().gap(8.0).child(studio_button(
        "dialog-manage-open-window",
        "New window",
        ButtonVariant::Default,
        false,
        t,
        move |s, tx| {
            s.instance_dialog = None;
            s.open_instance_in_secondary_window(&tid_win, tx);
        },
    ));
    actions = actions.child(studio_button(
        "dialog-manage-remove",
        "Remove…",
        ButtonVariant::Danger,
        false,
        t,
        move |s, _| {
            s.dialog_error = None;
            s.instance_dialog = Some(InstanceDialogMode::Remove {
                instance_id: tid_rm.clone(),
            });
        },
    ));
    if target.status == InstanceConnectionStatus::Connected {
        actions = actions.child(studio_button(
            "dialog-manage-signout",
            "Sign out…",
            ButtonVariant::Default,
            false,
            t,
            move |s, _| {
                s.dialog_error = None;
                s.instance_dialog = Some(InstanceDialogMode::SignOut {
                    instance_id: tid_out.clone(),
                });
            },
        ));
    } else {
        actions = actions.child(studio_button(
            "dialog-manage-signin",
            "Sign in",
            ButtonVariant::Primary,
            false,
            t,
            move |s, _| s.reconnect_instance(&tid_in),
        ));
    }

    (target.label.clone(), "Close", body, actions)
}
