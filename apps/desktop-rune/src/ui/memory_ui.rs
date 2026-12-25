//! Local conversation import, ported from
//! `apps/desktop/src/renderer/components/MemoryBootstrapView.tsx` and `memory-bootstrap.css`
//! (`#5643` / `#5884`). Copy is verbatim.

use rune::{Align, Color, El, Icon, ScrollSpec, Side, Tx, col, el, icon, row, spacer, text};

use crate::bus_bridge::BusRuntimeState;
use crate::desktop::{
    check_memory_receipt, load_memory_sources, start_memory_scan, submit_memory_import,
};
use crate::memory_bootstrap::{
    DAY_OPTIONS, DetectedSource, ImportStep, PACKET_MAX_BYTES, PACKET_MAX_SIGNALS, PreviewItem,
    SourceStatus, short_receipt,
};
use crate::state::AppState;
use crate::theme::{
    RADIUS_LG, RADIUS_MD, RADIUS_MODAL, RADIUS_POPOVER, RADIUS_SM, StudioTheme, fonts,
};

static ICON_SPARKLES: Icon = Icon {
    name: "oa-sparkles",
    view: 24.0,
    body: r#"<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z M20 3v4 M22 5h-4 M4 17v2 M5 18H3" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

static ICON_SHIELD_CHECK: Icon = Icon {
    name: "oa-shield-check",
    view: 24.0,
    body: r#"<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z M9 12l2 2 4-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

const PHASES: [&str; 4] = [
    "Scanning conversations",
    "Masking sensitive text",
    "Creating suggestions",
    "Ready to review",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Plain,
    Primary,
    Link,
}

/// `.oa-mb-btn`, `.is-primary`, `.is-link`.
fn button(
    key: impl Into<String>,
    label: impl Into<String>,
    kind: Kind,
    disabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let label: String = label.into();
    let (bg, fg, border) = match kind {
        Kind::Plain => (t.surface, t.text, t.border),
        Kind::Primary => (t.text, t.surface, Color::TRANSPARENT),
        Kind::Link => (Color::TRANSPARENT, t.accent_fg, Color::TRANSPARENT),
    };
    let mut btn = row()
        .key(key.into())
        .role("button")
        .label(label.as_str())
        .h(28.0)
        .px(if kind == Kind::Link { 5.0 } else { 10.0 })
        .center()
        .radius(RADIUS_MD)
        .fill(bg)
        .border(1.0, border)
        .opacity(if disabled { 0.55 } else { 1.0 })
        .child(text(label).font(fonts::SM_MEDIUM).color(fg).a11y_hidden());
    if !disabled {
        btn = btn.focusable(true).on_press(on_press);
        if kind != Kind::Primary {
            btn = btn.hover(t.surface_2);
        }
    }
    btn
}

/// `.oa-mb-footer`: the first of several buttons sits left, the primary sits right.
fn footer(buttons: Vec<El>, t: &StudioTheme) -> El {
    footer_at(buttons, false, t)
}

/// Three buttons spread out on wide windows; narrow ones keep the last two together.
fn footer_at(mut buttons: Vec<El>, spread: bool, t: &StudioTheme) -> El {
    let mut bar = row().w_full().flex_wrap().gap(10.0).items_center();
    let split = buttons.len() > 1;
    if !split {
        bar = bar.child(spacer());
    }
    let last = buttons.len().saturating_sub(1);
    for (idx, b) in buttons.drain(..).enumerate() {
        if spread && last > 1 && idx == last {
            bar = bar.child(spacer());
        }
        bar = bar.child(b);
        if split && idx == 0 {
            bar = bar.child(spacer());
        }
    }
    col()
        .w_full()
        .mt(16.0)
        .gap(14.0)
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
        .child(bar)
}

fn kicker(label: &'static str, t: &StudioTheme) -> El {
    row()
        .gap(7.0)
        .items_center()
        .child(icon(&ICON_SPARKLES, 16.0).color(t.accent_fg).a11y_hidden())
        .child(text(label).font(fonts::STEP).color(t.accent_fg))
}

fn heading(label: impl Into<String>, t: &StudioTheme) -> El {
    text(label.into())
        .font(fonts::XL_SEMI)
        .color(t.text)
        .wrap()
        .mt(10.0)
        .mb(6.0)
}

fn lead(body: impl Into<String>, t: &StudioTheme) -> El {
    text(body.into())
        .font(fonts::SM)
        .color(t.text_2)
        .wrap()
        .mb(16.0)
}

fn caption(body: impl Into<String>, t: &StudioTheme) -> El {
    text(body.into())
        .font(fonts::SM)
        .color(t.text_muted)
        .wrap()
        .mt(12.0)
}

/// `.oa-mb-box`: a borderless title, text and footer.
fn titled_box(title: &'static str, body: &'static str, buttons: Vec<El>, t: &StudioTheme) -> El {
    col()
        .w_full()
        .gap(4.0)
        .child(text(title).font(fonts::MD_SEMI).color(t.text))
        .child(text(body).font(fonts::SM).color(t.text_muted).wrap())
        .child(footer(buttons, t))
}

fn source_list(rows: Vec<El>, t: &StudioTheme) -> El {
    let mut list = col()
        .w_full()
        .mb(10.0)
        .px(14.0)
        .py(4.0)
        .radius(RADIUS_LG)
        .fill(t.surface_2)
        .border(1.0, t.divider);
    for (idx, r) in rows.into_iter().enumerate() {
        if idx > 0 {
            list = list.child(el().w_full().h(1.0).fill(t.divider).a11y_hidden());
        }
        list = list.child(r);
    }
    list
}

fn check_box(on: bool, t: &StudioTheme) -> El {
    let mut mark = el()
        .size(16.0, 16.0)
        .radius(3.0)
        .center()
        .fill(if on { t.accent } else { t.surface })
        .border(1.0, if on { t.accent } else { t.border_strong })
        .a11y_hidden();
    if on {
        mark = mark.child(text("✓").font(fonts::XS_SEMI).color(t.accent_text));
    }
    mark
}

fn static_row(name: String, note: String, t: &StudioTheme) -> El {
    row()
        .w_full()
        .h(44.0)
        .items_center()
        .gap(10.0)
        .child(text(name).font(fonts::SM_MEDIUM).color(t.text))
        .child(spacer())
        .child(text(note).font(fonts::STEP).color(t.text_muted))
}

fn source_status_label(source: &DetectedSource) -> String {
    match (source.sessions, source.status) {
        (1, _) => "1 session".into(),
        (n, _) if n > 0 => format!("{n} sessions"),
        (_, SourceStatus::Denied) => "Access denied".into(),
        _ => "None found".into(),
    }
}

fn phases(active: usize, t: &StudioTheme) -> El {
    let mut list = col().w_full().gap(18.0).mt(8.0);
    for (idx, phase) in PHASES.iter().enumerate() {
        let on = idx == active;
        let mark = if idx < active {
            "✓".to_owned()
        } else {
            (idx + 1).to_string()
        };
        list = list.child(
            row()
                .gap(10.0)
                .items_center()
                .child(
                    el().size(21.0, 21.0)
                        .radius(10.5)
                        .center()
                        .fill(if on { t.accent_fg } else { t.surface_2 })
                        .child(text(mark).font(fonts::XS_SEMI).color(if on {
                            t.surface
                        } else {
                            t.text_muted
                        })),
                )
                .child(
                    text(*phase)
                        .font(if on { fonts::SM_SEMI } else { fonts::SM })
                        .color(if on { t.text } else { t.text_2 }),
                ),
        );
    }
    list
}

fn days_picker(s: &AppState, t: &StudioTheme) -> El {
    let m = &s.memory;
    let mut wrap = col().child(button(
        "memory-days",
        format!("Last {} days ▾", m.since_days),
        Kind::Plain,
        m.detecting,
        t,
        |s, _| s.memory_days_open = !s.memory_days_open,
    ));
    if s.memory_days_open {
        let mut menu = col()
            .key("memory-days-menu")
            .role("listbox")
            .label("Conversation history")
            .on_escape(|s: &mut AppState, _| s.memory_days_open = false)
            .padding(6.0)
            .gap(2.0)
            .radius(RADIUS_POPOVER)
            .fill(t.surface)
            .border(1.0, t.border)
            .shadow(6.0, 18.0, t.shadow_color)
            .anchored("memory-days", Side::Bottom, Align::End, 4.0);
        for days in DAY_OPTIONS {
            menu = menu.child(button(
                format!("memory-days-{days}"),
                format!("Last {days} days"),
                Kind::Link,
                false,
                t,
                move |s, _| {
                    s.memory_days_open = false;
                    s.memory.since_days = days;
                    load_memory_sources(s);
                },
            ));
        }
        wrap = wrap.child(menu);
    }
    wrap
}

fn start_step(s: &AppState, host: &str, compact: bool, t: &StudioTheme) -> El {
    let m = &s.memory;
    let matched = m.sources.iter().filter(|x| x.sessions > 0).count();
    let total: usize = m.sources.iter().map(|x| x.sessions).sum();
    let selected = m.selected_sessions();
    let zero = !m.detecting && total == 0;
    let mut body = col()
        .w_full()
        .child(kicker("Memory · 1 of 3", t))
        .child(heading("Import memories from conversations", t))
        .child(lead(
            "Choose apps on this computer before reading any conversations. No other devices are scanned.",
            t,
        ));
    if let Some(receipt) = &m.pending_receipt {
        let mut buttons = Vec::new();
        if m.receipt_unknown {
            buttons.push(button(
                "memory-receipt-clear",
                "Start over",
                Kind::Plain,
                false,
                t,
                |s, _| s.memory.clear_receipt(),
            ));
        }
        buttons.push(button(
            "memory-receipt-check",
            if m.checking {
                "Checking…"
            } else {
                "Check status"
            },
            Kind::Primary,
            m.checking,
            t,
            |s, _| check_memory_receipt(s),
        ));
        body = body.child(
            col()
                .key("memory-receipt-card")
                .w_full()
                .gap(4.0)
                .child(text("Check your import").font(fonts::MD_SEMI).color(t.text))
                .child(
                    text(format!("Receipt {} · {host}", short_receipt(receipt)))
                        .font(fonts::SM)
                        .color(t.text_muted)
                        .wrap(),
                )
                .child(
                    text("We haven’t confirmed the result. Checking won’t send the excerpts again or charge twice.")
                        .font(fonts::SM)
                        .color(t.text_muted)
                        .wrap(),
                )
                .child(footer(buttons, t)),
        );
    }
    let summary = if m.detecting {
        "Checking apps on this computer…".to_owned()
    } else {
        format!(
            "{matched} {} matched",
            if matched == 1 { "app" } else { "apps" }
        )
    };
    body = body.child(
        row()
            .w_full()
            .flex_wrap()
            .gap(6.0)
            .mt(18.0)
            .mb(12.0)
            .items_center()
            .child(text(summary).font(fonts::SM_SEMI).color(t.text))
            .child(spacer())
            .child(days_picker(s, t)),
    );
    if !m.sources.is_empty() {
        let rows = m
            .sources
            .iter()
            .map(|source| {
                let harness = source.harness;
                let disabled = source.sessions == 0;
                let on = !disabled && m.selected.contains(harness);
                let mut r = row()
                    .key(format!("memory-source-{harness}"))
                    .role("checkbox")
                    .label(format!(
                        "{} {}",
                        source.display_name,
                        source_status_label(source)
                    ))
                    .checked(on)
                    .w_full()
                    .h(44.0)
                    .items_center()
                    .gap(10.0)
                    .child(check_box(on, t))
                    .child(
                        text(source.display_name.as_str())
                            .font(fonts::SM_MEDIUM)
                            .color(t.text)
                            .a11y_hidden(),
                    )
                    .child(spacer())
                    .child(
                        text(source_status_label(source))
                            .font(fonts::STEP)
                            .color(t.text_muted)
                            .a11y_hidden(),
                    );
                if disabled {
                    r = r.opacity(0.55);
                } else {
                    r = r
                        .focusable(true)
                        .on_press(move |s: &mut AppState| s.memory.toggle_source(harness));
                }
                r
            })
            .collect();
        body = body.child(source_list(rows, t));
    }
    let only = m.transcripts_only;
    body = body
        .child(
            row()
                .key("memory-transcripts-only")
                .role("checkbox")
                .label("Transcripts only")
                .checked(only)
                .focusable(true)
                .h(36.0)
                .gap(10.0)
                .items_center()
                .on_press(|s: &mut AppState| {
                    s.memory.transcripts_only = !s.memory.transcripts_only;
                })
                .child(check_box(only, t))
                .child(
                    text("Transcripts only")
                        .font(fonts::SM_MEDIUM)
                        .color(t.text)
                        .a11y_hidden(),
                ),
        )
        .child(
            text(if only {
                "Only your messages. Excludes personal instructions."
            } else {
                "Includes personal instructions for selected apps."
            })
            .font(fonts::STEP)
            .color(t.text_2)
            .wrap()
            .px(26.0),
        );
    body = if zero {
        body.child(
            col()
                .w_full()
                .mt(14.0)
                .gap(4.0)
                .child(
                    text("No local conversations found")
                        .font(fonts::SM_SEMI)
                        .color(t.text),
                )
                .child(
                    text("Use a web app or a conversation export.")
                        .font(fonts::SM)
                        .color(t.text_muted)
                        .wrap(),
                ),
        )
    } else {
        body.child(
            row()
                .w_full()
                .gap(9.0)
                .my(16.0)
                .items_start()
                .child(icon(&ICON_SHIELD_CHECK, 16.0).color(t.text_muted).a11y_hidden())
                .child(
                    text(format!(
                        "{selected} {} selected. Scanning and secret masking run on this device. Review excerpts before sending anything.",
                        if selected == 1 { "session" } else { "sessions" }
                    ))
                    .font(fonts::STEP)
                    .color(t.text_muted)
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0),
                ),
        )
    };
    let skip = button("memory-skip", "Skip", Kind::Link, false, t, |s, _| {
        s.leave_memory_import();
    });
    let web = |key: &'static str, kind| {
        button(key, "Web apps", kind, false, t, |s, _| {
            s.open_memory_page("/memory/import");
        })
    };
    let buttons = if zero {
        vec![skip, web("memory-web-primary", Kind::Primary)]
    } else {
        vec![
            web("memory-web", Kind::Link),
            skip,
            button(
                "memory-scan",
                "Scan",
                Kind::Primary,
                m.detecting || selected == 0 || m.pending_receipt.is_some(),
                t,
                |s, _| start_memory_scan(s),
            ),
        ]
    };
    body.child(footer_at(buttons, !compact, t))
}

fn quote_card(s: &AppState, item: &PreviewItem, first: bool, t: &StudioTheme) -> El {
    let id = item.id.clone();
    let label = format!(
        "{}{}{}",
        item.source_label,
        item.project
            .as_deref()
            .map_or_else(|| " · Personal".to_owned(), |p| format!(" · Project {p}")),
        if item.masked { " · Masked" } else { "" }
    );
    let mut card = col()
        .key(format!("memory-quote-{}", item.id))
        .w_full()
        .my(5.0)
        .px(14.0)
        .py(10.0)
        .gap(6.0)
        .radius(RADIUS_LG)
        .fill(t.surface_2)
        .border(1.0, t.divider)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(
                    text(label)
                        .font(fonts::STEP)
                        .color(t.text_muted)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(button(
                    format!("memory-remove-{}", item.id),
                    "Remove",
                    Kind::Link,
                    false,
                    t,
                    move |s, _| s.memory.remove_excerpt(&id),
                )),
        );
    let quote = || {
        text(item.quote.as_str())
            .font(fonts::SM)
            .color(t.text)
            .wrap()
    };
    if item.excerpt_count <= 1 {
        return card.child(quote());
    }
    // `LongSourceDisclosure`: the first source starts open.
    let open = first != s.memory.collapsed.contains(&item.id);
    let toggle = item.id.clone();
    card = card
        .child(
            row()
                .key(format!("memory-disclose-{}", item.id))
                .role("button")
                .label(item.title.as_str())
                .checked(open)
                .focusable(true)
                .gap(6.0)
                .on_press(move |s: &mut AppState| {
                    if !s.memory.collapsed.remove(&toggle) {
                        s.memory.collapsed.insert(toggle.clone());
                    }
                })
                .child(
                    text(if open { "▾" } else { "▸" })
                        .font(fonts::SM)
                        .color(t.text)
                        .a11y_hidden(),
                )
                .child(
                    text(item.title.as_str())
                        .font(fonts::SM_SEMI)
                        .color(t.text)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0)
                        .a11y_hidden(),
                ),
        )
        .child(
            text(format!(
                "{} characters · {} {} sent together",
                item.quote.chars().count(),
                item.excerpt_count,
                if item.excerpt_count == 1 {
                    "excerpt"
                } else {
                    "excerpts"
                }
            ))
            .font(fonts::STEP)
            .color(t.text_muted)
            .wrap(),
        );
    if open {
        let scrolled = item.id.clone();
        card = card
            .child(
                col()
                    .key(format!("memory-source-text-{}", item.id))
                    .label("Full source text")
                    .focusable(true)
                    .w_full()
                    .max_h(240.0)
                    .scroll(ScrollSpec::default())
                    .on_scroll_offset_state(move |s: &mut AppState, at, _| {
                        s.memory.note_scroll(&scrolled, at.offset[1], at.max[1]);
                    })
                    .child(quote()),
            )
            .child(
                text(s.memory.scroll_hint(&item.id))
                    .font(fonts::STEP)
                    .color(t.text_muted),
            );
    }
    card
}

fn preview_step(s: &AppState, host: &str, t: &StudioTheme) -> El {
    let m = &s.memory;
    let max_kib = PACKET_MAX_BYTES / 1024;
    let shown_kib = if m.items.is_empty() {
        0
    } else {
        m.packet_bytes().div_ceil(1024).max(1)
    };
    let sessions = m.scan.as_ref().map_or(0, |x| x.scanned_sessions);
    let cost = if m.flags.hosted {
        "Uses your Assistant credits."
    } else {
        "Subject to workspace usage limits."
    };
    let mut body = col()
        .w_full()
        .child(kicker("Private preview · 2 of 3", t))
        .child(heading("Review what leaves this device", t))
        .child(lead(
            format!("Only the selected excerpts and their labels will be sent to {host}. {cost}"),
            t,
        ))
        .child(
            row()
                .w_full()
                .flex_wrap()
                .gap(6.0)
                .items_center()
                .child(
                    text(format!(
                        "{} selected · {} excluded",
                        m.items.len(),
                        m.excluded.len()
                    ))
                    .font(fonts::SM_SEMI)
                    .color(t.text),
                )
                .child(spacer())
                .child(
                    text(format!("About {shown_kib} / {max_kib} KiB"))
                        .font(fonts::STEP)
                        .color(t.text_muted),
                ),
        )
        // The helper's packet does not report how many signals it left out.
        .child(caption(
            format!(
                "{sessions} {} scanned · Balanced across selected apps",
                if sessions == 1 { "session" } else { "sessions" }
            ),
            t,
        ));
    for (idx, item) in m.items.iter().enumerate() {
        body = body.child(quote_card(s, item, idx == 0, t));
    }
    if !m.excluded.is_empty() {
        body = body.child(row().child(button(
            "memory-undo",
            "Undo removal",
            Kind::Link,
            false,
            t,
            |s, _| s.memory.undo_removal(),
        )));
    }
    if m.over_budget() {
        body = body.child(caption(
            format!(
                "Remove some excerpts to stay within {max_kib} KiB and {PACKET_MAX_SIGNALS} signals."
            ),
            t,
        ));
    }
    body.child(caption(
        if m.items.is_empty() {
            "Nothing selected. Nothing will be sent or charged."
        } else {
            "Check for sensitive details before sending. You’ll review each suggestion before saving it."
        },
        t,
    ))
    .child(footer(
        vec![
            button("memory-back", "Back", Kind::Plain, false, t, |s, _| {
                s.memory.back_to_start();
            }),
            button(
                "memory-suggest",
                "Suggest memories",
                Kind::Primary,
                m.items.is_empty() || m.over_budget(),
                t,
                |s, _| submit_memory_import(s),
            ),
        ],
        t,
    ))
}

fn scanned_rows(s: &AppState, distilling: bool, t: &StudioTheme) -> Vec<El> {
    let m = &s.memory;
    match m.scan.as_ref().filter(|_| distilling) {
        Some(scan) => scan
            .harnesses
            .iter()
            .map(|(name, n)| static_row(name.clone(), format!("{n} scanned"), t))
            .collect(),
        None => m
            .sources
            .iter()
            .filter(|x| m.selected.contains(x.harness))
            .enumerate()
            .map(|(idx, x)| {
                let note = if idx == 0 { "Scanning…" } else { "Waiting" };
                static_row(x.display_name.clone(), note.into(), t)
            })
            .collect(),
    }
}

fn step_body(s: &AppState, host: &str, compact: bool, t: &StudioTheme) -> El {
    let m = &s.memory;
    match m.step {
        ImportStep::Start => start_step(s, host, compact, t),
        ImportStep::Preview => preview_step(s, host, t),
        ImportStep::Scan => col()
            .w_full()
            .child(kicker("Memory · 2 of 3", t))
            .child(heading("Scanning conversations", t))
            .child(lead(
                "Keep Desktop open. Quitting stops the scan. Nothing has been sent.",
                t,
            ))
            .child(source_list(scanned_rows(s, false, t), t))
            .child(phases(0, t))
            .child(footer(
                vec![button(
                    "memory-stop-scan",
                    "Stop scan",
                    Kind::Plain,
                    false,
                    t,
                    |s, _| s.memory.stop_scan(),
                )],
                t,
            )),
        ImportStep::Distill => {
            let receipt = m.active_receipt.as_deref().map_or("", short_receipt);
            col()
                .w_full()
                .child(kicker("Memory · 2 of 3", t))
                .child(heading("Creating suggestions", t))
                .child(lead(
                    format!("Waiting for suggestions from {host}. You can close the app after upload. Check receipt {receipt} in Memory or Inbox. You won’t be charged twice."),
                    t,
                ))
                .child(source_list(scanned_rows(s, true, t), t))
                .child(phases(2, t))
                .child(footer(
                    vec![
                        button(
                            "memory-stop-waiting",
                            "Stop waiting",
                            Kind::Plain,
                            false,
                            t,
                            |s, _| s.memory.stop_waiting(),
                        ),
                        button(
                            "memory-leave",
                            "Leave & check later",
                            Kind::Primary,
                            false,
                            t,
                            |s, _| s.open_memory_page("/memory"),
                        ),
                    ],
                    t,
                ))
        }
        ImportStep::Ready => {
            let n = m.ready_count;
            col()
                .w_full()
                .child(kicker("Memory · 3 of 3", t))
                .child(heading(
                    format!(
                        "{n} suggested {}",
                        if n == 1 { "memory" } else { "memories" }
                    ),
                    t,
                ))
                .child(lead(
                    "Nothing saved yet. Review the suggestions now or return from Memory or Inbox.",
                    t,
                ))
                .child(footer(
                    vec![
                        button("memory-later", "Later", Kind::Plain, false, t, |s, _| {
                            s.open_memory_page("/memory");
                        }),
                        button(
                            "memory-review",
                            "Review suggestions",
                            Kind::Primary,
                            false,
                            t,
                            |s, _| s.open_memory_page("/memory/review"),
                        ),
                    ],
                    t,
                ))
        }
        ImportStep::Blocked => titled_box(
            "Couldn’t verify redaction",
            "Nothing was sent. Try again when the issue is resolved.",
            vec![button(
                "memory-blocked-back",
                "Back",
                Kind::Plain,
                false,
                t,
                |s, _| s.memory.back_to_start(),
            )],
            t,
        ),
        ImportStep::Limited => titled_box(
            "Processing unavailable",
            "Nothing was sent. Try again when the issue is resolved.",
            vec![button(
                "memory-limited-back",
                "Back",
                Kind::Plain,
                false,
                t,
                |s, _| s.memory.back_from_limited(),
            )],
            t,
        ),
        ImportStep::Nothing => titled_box(
            "No new suggestions",
            "Nothing new was found after checking for existing memories.",
            vec![
                button("memory-none-back", "Back", Kind::Plain, false, t, |s, _| {
                    s.memory.back_to_start()
                }),
                button(
                    "memory-open",
                    "Open Memory",
                    Kind::Primary,
                    false,
                    t,
                    |s, _| s.open_memory_page("/memory"),
                ),
            ],
            t,
        ),
    }
}

/// The wide solo screen (`.oa-mb-shell`).
pub fn memory_import_screen(s: &AppState, compact: bool, t: &StudioTheme) -> El {
    let host = s.active_instance().map(|i| i.host()).unwrap_or_default();
    let pill = if s.offline {
        "Offline"
    } else {
        match s.bus_supervisor.state {
            BusRuntimeState::Running => "Helper ready",
            BusRuntimeState::Starting => "Starting helper",
            BusRuntimeState::Stopped => "Checking helper",
            BusRuntimeState::Error => "Helper offline",
        }
    };
    // `.oa-pill`, `.oa-pill.ok`: green with a dot once the helper is ready.
    let ready = !s.offline && s.bus_supervisor.state == BusRuntimeState::Running;
    let (pill_fill, pill_text, pill_border) = if ready {
        (t.success_soft, t.success_fg, Color::TRANSPARENT)
    } else {
        (t.surface_2, t.text_2, t.divider)
    };
    let header = row()
        .key("memory-titlebar")
        .window_drag()
        .w_full()
        .h(38.0)
        .px(12.0)
        .items_center()
        .child(spacer().window_drag())
        .child(
            text(host.as_str())
                .font(fonts::XS)
                .color(t.text_muted)
                .truncate()
                .max_w(220.0),
        )
        .child(spacer().window_drag())
        .child(
            row()
                .key("helper-status-pill")
                .role("button")
                .label(pill)
                .focusable(true)
                .h(18.0)
                .px(6.0)
                .gap(4.0)
                .items_center()
                .radius(RADIUS_SM)
                .fill(pill_fill)
                .border(1.0, pill_border)
                .on_press(|s: &mut AppState| s.helper_open = !s.helper_open)
                .child(
                    el().size(7.0, 7.0)
                        .radius(3.5)
                        .fill(pill_text)
                        .a11y_hidden(),
                )
                .child(text(pill).font(fonts::XS).color(pill_text).a11y_hidden()),
        );
    let mut trace = col().w_full();
    if let Some((notice, is_error)) = &s.memory.notice {
        // `.oa-mb-strip` and `.is-error` (danger tint with a 3px leading rule).
        let mut strip = row()
            .key("memory-notice")
            .role(if *is_error { "alert" } else { "status" })
            .label(notice.as_str())
            .w_full()
            .mb(14.0)
            .radius(RADIUS_MD)
            .fill(if *is_error {
                t.danger_soft
            } else {
                t.surface_2
            });
        if *is_error {
            strip = strip.child(el().w(3.0).h_full().fill(t.danger).a11y_hidden());
        }
        trace = trace.child(
            strip.child(
                text(notice.as_str())
                    .font(fonts::SM)
                    .color(t.text)
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0)
                    .padding(12.0)
                    .a11y_hidden(),
            ),
        );
    }
    trace = trace.child(step_body(s, &host, compact, t));
    let card = col()
        .key("memory-card")
        .w_full()
        .max_w(740.0)
        .px(if compact { 14.0 } else { 28.0 })
        .py(if compact { 16.0 } else { 26.0 })
        .radius(RADIUS_MODAL)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(6.0, 20.0, t.shadow_color)
        .child(trace);
    let mut screen = col()
        .key("memory-screen")
        .w_full()
        .h_full()
        .fill(t.chrome)
        .child(header)
        .child(
            col()
                .key("memory-stage")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec::default())
                .items_center()
                .px(if compact { 12.0 } else { 20.0 })
                .py(if compact { 12.0 } else { 26.0 })
                // Spacers collapse when the card overflows (`place-items: safe center`).
                .child(spacer())
                .child(card)
                .child(spacer()),
        );
    if s.helper_open {
        screen = screen.child(crate::ui::overlays::helper_popover(s, t));
    }
    screen
}
