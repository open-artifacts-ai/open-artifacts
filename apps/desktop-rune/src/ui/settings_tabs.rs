//! The `Updates` and `Advanced` Settings sections, ported from `SettingsView.tsx:726-788`
//! with the `.dsetup` rules of `connector-setup.css`.

use rune::{El, Tx, col, el, row, text};

use crate::advanced_actions::cli_bin_label;
use crate::state::{AppState, UpdateCheck};
use crate::theme::{RADIUS_LG, RADIUS_MD, StudioTheme, fonts};

/// `.dsetup` text runs at line height 1.45.
pub(crate) const HEADING: rune::tok::TextStyle = fonts::LG_SEMI.lh(23.2);
pub(crate) const TITLE: rune::tok::TextStyle = fonts::SM_SEMI.lh(18.85);
pub(crate) const BODY: rune::tok::TextStyle = fonts::SM.lh(18.85);
pub(crate) const SUB: rune::tok::TextStyle = fonts::XS.lh(16.7);

/// `.dsetup .btn`: 28px, 38px on narrow screens, strong border.
fn chunk_button(
    key: &'static str,
    label: &'static str,
    disabled: bool,
    narrow: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut button = row()
        .key(key)
        .role("button")
        .label(label)
        .h(if narrow { 38.0 } else { 28.0 })
        .px(10.0)
        .center()
        .radius(RADIUS_MD)
        .fill(if disabled { t.surface_2 } else { t.surface })
        .border(1.0, t.border_strong)
        .child(
            text(label)
                .font(fonts::SM_MEDIUM)
                .color(if disabled { t.text_muted } else { t.text })
                .a11y_hidden(),
        );
    if !disabled {
        button = button.focusable(true).hover(t.surface_2).on_press(on_press);
    }
    button
}

/// `.chunk`: copy then actions; two actions wrap under the copy on narrow screens.
fn chunk(
    key: &'static str,
    title: impl Into<String>,
    detail: impl Into<String>,
    actions: Vec<El>,
    narrow: bool,
    t: &StudioTheme,
) -> El {
    let wraps = narrow && actions.len() > 1;
    let copy = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(3.0)
        .child(text(title.into()).font(TITLE).color(t.text).wrap())
        .child(text(detail.into()).font(SUB).color(t.text_2).wrap());
    let mut group = row().gap(6.0).px(3.0).items_center();
    for action in actions {
        group = group.child(action);
    }
    let chunk = if wraps {
        col().gap(12.0).child(copy.w_full()).child(group)
    } else {
        row().gap(12.0).items_center().child(copy).child(group)
    };
    chunk.key(key).w_full().px(15.0).py(13.0)
}

fn section(
    key: &'static str,
    heading: &'static str,
    sub: impl Into<String>,
    rows: Vec<El>,
    t: &StudioTheme,
) -> El {
    let mut card = col()
        .w_full()
        .radius(RADIUS_LG)
        .fill(t.surface)
        .border(1.0, t.divider)
        .mt(8.0);
    for (idx, item) in rows.into_iter().enumerate() {
        if idx > 0 {
            card = card.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
        }
        card = card.child(item);
    }
    col()
        .key(key)
        .w_full()
        .child(text(heading).font(HEADING).color(t.text))
        .child(text(sub.into()).font(SUB).color(t.text_2).mt(3.0).wrap())
        .child(card)
}

pub fn updates_section(s: &AppState, narrow: bool, t: &StudioTheme) -> El {
    let detail = match &s.update_check {
        UpdateCheck::Idle => "Check for a newer version.".to_owned(),
        UpdateCheck::Checking => "Checking for updates…".to_owned(),
        UpdateCheck::UpToDate => "Up to date.".to_owned(),
        UpdateCheck::Available { version } => format!("Version {version} is available."),
        UpdateCheck::Downloading { version, percent } => {
            format!("Downloading version {version} · {percent}%")
        }
        UpdateCheck::Verifying { version } => format!("Verifying version {version}…"),
        UpdateCheck::Ready { version } => format!("Version {version} is ready to install."),
        UpdateCheck::DownloadFailed { .. } => "Download failed. Try again.".to_owned(),
        UpdateCheck::InstallFailed { .. } => "Could not start the installer. Try again.".to_owned(),
        UpdateCheck::Failed => "Update check failed. Try again.".to_owned(),
    };
    let platform = if cfg!(target_os = "macos") {
        "Mac"
    } else if cfg!(windows) {
        "Windows"
    } else {
        "Linux"
    };
    let button = |key, label, run: fn(&mut AppState, &mut Tx)| {
        chunk_button(key, label, false, narrow, t, run)
    };
    let action = match &s.update_check {
        UpdateCheck::Available { .. } => {
            button("settings-download-update", "Download update", |s, _| {
                s.download_update();
            })
        }
        UpdateCheck::Downloading { .. } | UpdateCheck::Verifying { .. } => {
            button("settings-cancel-update", "Cancel", |s, _| s.cancel_update())
        }
        UpdateCheck::Ready { .. } => {
            button("settings-install-update", "Restart to install", |s, tx| {
                s.restart_to_install(tx)
            })
        }
        UpdateCheck::DownloadFailed { .. } => {
            button("settings-retry-update", "Retry", |s, _| s.download_update())
        }
        UpdateCheck::InstallFailed { .. } => button("settings-retry-update", "Retry", |s, tx| {
            s.restart_to_install(tx);
        }),
        UpdateCheck::Idle | UpdateCheck::Checking | UpdateCheck::UpToDate | UpdateCheck::Failed => {
            chunk_button(
                "settings-check-updates",
                "Check for updates",
                s.update_check == UpdateCheck::Checking,
                narrow,
                t,
                |s, _| s.check_for_updates(),
            )
        }
    };
    section(
        "settings-updates-section",
        "Updates",
        format!("Open Artifacts for {platform}"),
        vec![chunk(
            "settings-row-version",
            format!("Version {}", env!("CARGO_PKG_VERSION")),
            detail,
            vec![action],
            narrow,
            t,
        )],
        t,
    )
}

pub fn advanced_section(s: &AppState, narrow: bool, t: &StudioTheme) -> El {
    let host = s.active_instance().map(|i| i.host()).unwrap_or_default();
    let signed_out = s.connected_active_instance().is_none();
    let workspace = if s.offline {
        format!("{host} · Offline")
    } else {
        host.clone()
    };
    let cli_ready = s.cli_ready;
    let cli_detail = if cli_ready {
        format!("Install oa and oa-bus in {}.", cli_bin_label())
    } else {
        "Available in the installed desktop app".to_owned()
    };
    let button = |key, label, disabled, run: fn(&mut AppState, &mut Tx)| {
        chunk_button(key, label, disabled, narrow, t, run)
    };

    let rows = vec![
        chunk(
            "settings-row-helper",
            "Desktop helper",
            format!("Delivers live messages and comments for agents on {host}."),
            vec![button(
                "settings-review-helper",
                "Review status",
                false,
                |s, _| s.review_helper_status(),
            )],
            narrow,
            t,
        ),
        chunk(
            "settings-row-workspace",
            "Workspace",
            workspace,
            vec![
                button(
                    "settings-switch-workspace",
                    "Switch workspace",
                    false,
                    |s, _| s.switch_workspace(),
                ),
                button("settings-sign-out", "Sign out", signed_out, |s, _| {
                    s.request_sign_out_active();
                }),
            ],
            narrow,
            t,
        ),
        chunk(
            "settings-row-diagnostics",
            "Diagnostics",
            "Check activity on this computer.",
            vec![button("settings-show-logs", "Show logs", false, |s, tx| {
                s.show_logs(tx);
            })],
            narrow,
            t,
        ),
        chunk(
            "settings-row-manual",
            "Manual setup",
            "For apps that need a connection link.",
            vec![
                button("settings-copy-link", "Copy link", signed_out, |s, tx| {
                    s.copy_connection_link(tx);
                }),
                button(
                    "settings-copy-mcp",
                    "Copy MCP config",
                    signed_out,
                    |s, tx| s.copy_mcp_config(tx),
                ),
            ],
            narrow,
            t,
        ),
        chunk(
            "settings-row-cli",
            "CLI tools",
            cli_detail,
            vec![button(
                "settings-install-cli",
                "Install CLI tools",
                !cli_ready,
                |s, _| s.install_cli(),
            )],
            narrow,
            t,
        ),
    ];
    section(
        "settings-advanced-section",
        "Advanced",
        "Local connections and troubleshooting.",
        rows,
        t,
    )
}
