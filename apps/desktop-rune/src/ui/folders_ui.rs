//! Settings > Synced folders, following the shipped `SettingsView.tsx` folders section.

use rune::{El, col, el, row, spacer, text};

use crate::folder_sync::FOLDER_UNAVAILABLE;
use crate::instances::InstanceConnectionStatus;
use crate::state::{AppState, SyncedFolderInfo};
use crate::theme::{RADIUS_MODAL, StudioTheme, fonts};
use crate::ui::instances_ui::{ButtonVariant, studio_button};

pub fn folders_section(s: &AppState, narrow: bool, t: &StudioTheme) -> El {
    let active = s.active_instance();
    let host = active.map(|i| i.host()).unwrap_or_default();
    // The shipped list is the current workspace's folders.
    let folders: Vec<&SyncedFolderInfo> = s
        .folders
        .iter()
        .filter(|f| active.is_some_and(|i| i.instance_id == f.instance_id))
        .collect();

    let mut head = row().w_full().gap(12.0).items_center().child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(3.0)
            .child(text("Synced folders").font(fonts::LG_SEMI).color(t.text))
            .child(
                text(format!("Files on this computer that you keep in {host}."))
                    .font(fonts::SM)
                    .color(t.text_muted)
                    .wrap(),
            ),
    );
    if !folders.is_empty() {
        head = head.child(studio_button(
            "folders-add",
            "Sync a folder",
            ButtonVariant::Default,
            false,
            t,
            |s, tx| s.pick_synced_folder(tx),
        ));
    }

    let mut section = col()
        .key("settings-folders-section")
        .w_full()
        .gap(12.0)
        .child(head);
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
    if folders.is_empty() {
        card = card.child(layout(
            narrow,
            title_block(
                "No synced folders".into(),
                "Choose a folder to keep its files up to date here.".into(),
                t,
            ),
            studio_button(
                "folders-choose",
                "Choose folder",
                ButtonVariant::Default,
                false,
                t,
                |s, tx| s.pick_synced_folder(tx),
            ),
        ));
    }
    for (idx, folder) in folders.into_iter().enumerate() {
        if idx > 0 {
            card = card.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
        }
        card = card.child(folder_row(s, folder, t));
    }
    section.child(card)
}

fn layout(narrow: bool, info: El, action: El) -> El {
    let body = if narrow {
        col().gap(10.0).child(info).child(row().child(action))
    } else {
        row().gap(12.0).items_center().child(info).child(action)
    };
    body.w_full().px(15.0).py(13.0)
}

fn title_block(title: String, detail: String, t: &StudioTheme) -> El {
    col()
        .grow(1.0)
        .min_w(0.0)
        .gap(3.0)
        .child(text(title).font(fonts::SM_SEMI).color(t.text).wrap())
        .child(
            text(detail)
                .font(fonts::XS_MEDIUM)
                .color(t.text_muted)
                .wrap(),
        )
}

fn moved(folder: &SyncedFolderInfo) -> bool {
    folder.error.as_deref() == Some(FOLDER_UNAVAILABLE)
}

fn offline(s: &AppState, folder: &SyncedFolderInfo) -> bool {
    s.offline
        || folder.offline
        || s.registry
            .get_by_id(&folder.instance_id)
            .is_none_or(|i| i.status != InstanceConnectionStatus::Connected)
}

fn status_label(s: &AppState, folder: &SyncedFolderInfo) -> &'static str {
    if moved(folder) {
        "Folder moved"
    } else if folder.paused {
        "Paused"
    } else if folder.syncing {
        "Syncing"
    } else if offline(s, folder) {
        "Offline"
    } else if folder.error.is_some() {
        "Error"
    } else if folder.pending_changes > 0 {
        "Pending"
    } else {
        "Synced"
    }
}

fn panel_sentence(s: &AppState, folder: &SyncedFolderInfo) -> String {
    let count = |n: usize, noun: &str| format!("{n} {noun}{}", if n == 1 { "" } else { "s" });
    let mut parts = Vec::new();
    match status_label(s, folder) {
        "Synced" => parts.push("All changes saved.".to_owned()),
        "Offline" => parts.push("Sync resumes when you reconnect.".to_owned()),
        "Pending" | "Syncing" => {}
        _ => parts.push("You can still read saved copies.".to_owned()),
    }
    if folder.pending_changes > 0 {
        parts.push(format!(
            "{} not uploaded yet.",
            count(folder.pending_changes, "change")
        ));
    }
    if folder.conflict_count > 0 {
        parts.push(format!(
            "{} to resolve.",
            count(folder.conflict_count, "conflict")
        ));
    }
    parts.join(" ")
}

fn display_path(path: &str) -> String {
    std::env::var("HOME")
        .ok()
        .filter(|home| !home.is_empty())
        .and_then(|home| path.strip_prefix(&home).map(|rest| (home, rest.to_owned())))
        .filter(|(_, rest)| rest.starts_with('/'))
        .map_or_else(|| path.to_owned(), |(_, rest)| format!("~{rest}"))
}

fn link(
    key: String,
    label: &'static str,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut rune::Tx) + 'static,
) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .h(24.0)
        .items_center()
        .on_press(on_press)
        .child(
            text(label)
                .font(fonts::XS_MEDIUM)
                .color(t.accent_fg)
                .a11y_hidden(),
        )
}

fn folder_row(s: &AppState, folder: &SyncedFolderInfo, t: &StudioTheme) -> El {
    let id = folder.folder_id.clone();
    let open = s.folder_details.as_deref() == Some(id.as_str());
    let detail = format!(
        "{} · {}",
        status_label(s, folder),
        display_path(&folder.root_path)
    );
    let toggle = {
        let id = id.clone();
        studio_button(
            format!("folder-details-{id}"),
            "Details",
            ButtonVariant::Default,
            false,
            t,
            move |s, _| {
                s.folder_details =
                    (s.folder_details.as_deref() != Some(id.as_str())).then(|| id.clone());
            },
        )
        .expanded(open)
    };
    // One button fits beside the title at 390px, as in the shipped row.
    let head = layout(
        false,
        title_block(folder.display_name.clone(), detail, t),
        toggle,
    );
    if !open {
        return head;
    }

    let mut links = row().gap(16.0);
    let paused = folder.paused;
    if moved(folder) {
        let id = id.clone();
        links = links.child(link(
            format!("folder-locate-{id}"),
            "Locate folder",
            t,
            move |s, tx| s.locate_folder(&id, tx),
        ));
    } else {
        let toggle_id = id.clone();
        links = links.child(link(
            format!("folder-pause-{id}"),
            if paused { "Resume sync" } else { "Pause sync" },
            t,
            move |s, _| s.set_folder_paused(&toggle_id, !paused),
        ));
        if !paused {
            let sync_id = id.clone();
            links = links.child(link(
                format!("folder-sync-{id}"),
                "Sync now",
                t,
                move |s, _| s.sync_folder_now(&sync_id),
            ));
        }
    }
    let stop_id = id.clone();
    links = links.child(link(
        format!("folder-stop-{id}"),
        "Stop syncing...",
        t,
        move |s, _| s.folder_stop_confirm = Some(stop_id.clone()),
    ));

    // The panel sits inside the card's 1px border.
    col().w_full().child(head).child(
        col().w_full().px(1.0).child(
            col()
                .w_full()
                .px(15.0)
                .py(12.0)
                .gap(6.0)
                .fill(t.surface_2)
                .child(
                    text(folder.display_name.clone())
                        .font(fonts::SM_SEMI)
                        .color(t.text),
                )
                .child(
                    text(panel_sentence(s, folder))
                        .font(fonts::XS_MEDIUM)
                        .color(t.text_muted)
                        .wrap(),
                )
                .child(links),
        ),
    )
}

pub fn stop_syncing_dialog(s: &AppState, t: &StudioTheme) -> Option<El> {
    let id = s.folder_stop_confirm.clone()?;
    let folder = s.folders.iter().find(|f| f.folder_id == id)?;
    let title = format!("Stop syncing \"{}\"?", folder.display_name);
    let body = format!(
        "Your local files in {} and your artifacts in Open Artifacts will both stay untouched. Future changes will simply stop syncing.",
        display_path(&folder.root_path)
    );
    let modal = col()
        .key("folder-stop-dialog")
        .role("dialog")
        .label(title.as_str())
        .modal_tx(true, |s: &mut AppState, _| s.folder_stop_confirm = None)
        .w_full()
        .max_w(430.0)
        .padding(20.0)
        .gap(12.0)
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(10.0, 28.0, t.shadow_color)
        .child(text(title).font(fonts::LG_SEMI).color(t.text).wrap())
        .child(text(body).font(fonts::SM).color(t.text_muted).wrap())
        .child(
            row()
                .w_full()
                .gap(8.0)
                .child(spacer())
                .child(studio_button(
                    "folder-stop-cancel",
                    "Cancel",
                    ButtonVariant::Default,
                    false,
                    t,
                    |s, _| s.folder_stop_confirm = None,
                ))
                .child(studio_button(
                    "folder-stop-confirm",
                    "Stop syncing",
                    ButtonVariant::Danger,
                    false,
                    t,
                    move |s, _| s.remove_folder(&id),
                )),
        );
    Some(
        el().key("folder-stop-scrim")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .fill(t.scrim)
            .padding(16.0)
            .center()
            .child(modal),
    )
}
