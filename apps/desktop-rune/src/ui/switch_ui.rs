//! `Switch workspace`, ported from `SettingsView.tsx` (`.switch-card`) and `settings.css`.

use rune::tok::TextStyle;
use rune::{Color, El, ScrollSpec, Span, Tx, col, el, rich, row, spacer, text, text_input};

use crate::state::AppState;
use crate::theme::{
    RADIUS_LG, RADIUS_MD, RADIUS_SM, StudioTheme, TITLEBAR_HEIGHT, fonts, mac_light_green,
    mac_light_red, mac_light_yellow,
};
use crate::ui::settings_tabs::BODY;
use crate::ui::titlebar::oa_brand_mark;
use crate::workspace_address::{Address, resolve_with_domain, saved_input_with_domain};

/// The card's 12px text: buttons, then the note, waiting and error lines.
const BUTTON: TextStyle = TextStyle::new(12.0, 500.0);
const SMALL: TextStyle = TextStyle::new(12.0, 400.0).lh(17.4);
const BAR_TITLE: TextStyle = TextStyle::new(12.5, 600.0);

#[derive(Clone, Copy)]
enum Style {
    Ghost,
    Default,
    Accent,
}

/// `.switch-card .oa-btn.sm`: 24px, growing when its label wraps.
fn button(
    key: &'static str,
    label: String,
    style: Style,
    disabled: bool,
    t: &StudioTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let (mut fill, mut fg, mut border) = match style {
        Style::Ghost => (Color::TRANSPARENT, t.text_2, Color::TRANSPARENT),
        Style::Default => (t.surface, t.text, t.border_strong),
        Style::Accent => (t.text, t.surface, t.text),
    };
    if disabled {
        (fill, fg, border) = (t.surface_2, t.text_muted, t.border_strong);
    }
    let pad = if matches!(style, Style::Ghost) {
        4.0
    } else {
        8.0
    };
    let mut button = row()
        .key(key)
        .role("button")
        .label(label.as_str())
        .min_h(24.0)
        .px(pad)
        .center()
        .radius(RADIUS_SM)
        .fill(fill)
        .border(1.0, border)
        .child(text(label).font(BUTTON).color(fg).a11y_hidden());
    if !disabled {
        button = button.focusable(true).on_press(on_press);
    }
    button
}

fn titlebar(t: &StudioTheme) -> El {
    col()
        .w_full()
        .child(
            row()
                .key("switch-titlebar")
                .w_full()
                .h(TITLEBAR_HEIGHT - 1.0)
                .px(14.0)
                .gap(10.0)
                .items_center()
                .fill(t.chrome)
                .window_drag()
                .child(
                    row()
                        .gap(8.0)
                        .a11y_hidden()
                        .child(el().size(12.0, 12.0).radius(6.0).fill(mac_light_red()))
                        .child(el().size(12.0, 12.0).radius(6.0).fill(mac_light_yellow()))
                        .child(el().size(12.0, 12.0).radius(6.0).fill(mac_light_green())),
                )
                .child(oa_brand_mark(15.0, t))
                .child(
                    text("Open Artifacts · Switch Workspace")
                        .font(BAR_TITLE)
                        .color(t.text)
                        .grow(1.0)
                        .min_w(0.0)
                        .truncate(),
                ),
        )
        .child(el().w_full().h(1.0).fill(t.divider).a11y_hidden())
}

fn line(t: &StudioTheme) -> El {
    el().w_full().h(1.0).fill(t.divider).a11y_hidden()
}

fn submit(s: &mut AppState, tx: &mut Tx) {
    if s.signin_waiting_origin.is_some() {
        return;
    }
    let current = s.connected_active_instance().map(|i| i.origin.clone());
    if let Address::Valid(url) = resolve_with_domain(&s.signin_input.text, s.hosted_base_domain)
        && current.as_deref() != Some(url.as_str())
    {
        s.signin_input.replace_text(&url);
        let _ = crate::desktop::start_loopback_browser_signin(s, tx);
    }
}

pub fn switch_screen(s: &AppState, narrow: bool, system_dark: bool, t: &StudioTheme) -> El {
    let (origin, host) = s
        .connected_active_instance()
        .map(|i| (i.origin.clone(), i.host()))
        .unwrap_or_default();
    let waiting = s.signin_waiting_origin.is_some();
    let address = resolve_with_domain(&s.signin_input.text, s.hosted_base_domain);
    let can_continue = !waiting && matches!(&address, Address::Valid(url) if *url != origin);
    let stay = saved_input_with_domain(&origin, s.hosted_base_domain);
    let stay = if stay.is_empty() { host.clone() } else { stay };

    let lead = format!("You stay signed into {host} until the new sign-in finishes.");
    let at = "You stay signed into ".len();
    let intro = "Enter a new workspace address to sign in using your browser. ";
    let paragraph = format!("{intro}{lead}");
    let bold = Span::new(intro.len() + at, intro.len() + at + host.len()).weight(600.0);

    let head = col()
        .w_full()
        .px(18.0)
        .py(14.0)
        .child(row().w_full().mb(8.0).child(button(
            "switch-back",
            format!("← Back to {host}"),
            Style::Ghost,
            false,
            t,
            |s, _| s.cancel_switch_workspace(),
        )))
        .child(
            text("Switch workspace")
                .font(fonts::LG_SEMI.lh(23.2))
                .color(t.text),
        )
        .child(
            rich(paragraph, vec![bold])
                .font(BODY)
                .color(t.text_2)
                .w_full()
                .mt(4.0),
        );

    let mut input = text_input(&s.signin_input, fonts::SM)
        .key("switch-address")
        .label("Workspace address")
        .color(t.text)
        .w_full()
        .px(8.0)
        .py(if narrow { 9.0 } else { 6.0 })
        .min_h(if narrow { 36.0 } else { 30.0 })
        .radius(RADIUS_MD)
        .fill(t.surface)
        .border(1.0, t.border_strong)
        .disabled(waiting);
    if !waiting {
        input = input
            .on_edit(|s: &mut AppState| {
                s.signin_error = None;
                &mut s.signin_input
            })
            .on_submit(submit);
    }

    let mut body = col()
        .w_full()
        .px(18.0)
        .py(16.0)
        .gap(12.0)
        .child(
            text("Workspace address")
                .font(fonts::SM_MEDIUM)
                .color(t.text),
        )
        .child(input)
        .child(
            row()
                .w_full()
                .px(10.0)
                .py(8.0)
                .radius(RADIUS_MD)
                .fill(t.surface_2)
                .border(1.0, t.divider)
                .child(
                    text(
                        "Local synced folders on disk are never deleted when switching workspaces.",
                    )
                    .font(SMALL)
                    .color(t.text_2)
                    .grow(1.0)
                    .wrap(),
                ),
        );
    if waiting {
        body = body.child(
            row().role("status").w_full().child(
                text("Waiting for sign-in in your browser...")
                    .font(SMALL)
                    .color(t.text)
                    .wrap(),
            ),
        );
    }
    let invalid = match address {
        Address::Invalid(error) => Some(error.to_owned()),
        _ => None,
    };
    let failed = if waiting {
        None
    } else {
        s.signin_error.clone()
    };
    for error in failed.into_iter().chain(invalid) {
        body = body.child(
            row()
                .role("alert")
                .w_full()
                .child(text(error).font(SMALL).color(t.danger).grow(1.0).wrap()),
        );
    }

    let foot = row()
        .w_full()
        .px(18.0)
        .py(12.0)
        .gap(8.0)
        .items_center()
        .flex_wrap()
        .fill(t.surface_2)
        .child(button(
            "switch-cancel",
            format!("Cancel (stay on {stay})"),
            Style::Default,
            false,
            t,
            |s, _| s.cancel_switch_workspace(),
        ))
        .child(spacer())
        .child(button(
            "switch-continue",
            "Continue in browser".into(),
            Style::Accent,
            !can_continue,
            t,
            submit,
        ));

    let card = col()
        .key("switch-card")
        .w_full()
        .radius(RADIUS_LG)
        .fill(t.surface)
        .border(1.0, t.border)
        .clip_rounded(RADIUS_LG)
        .child(head)
        .child(line(t))
        .child(body)
        .child(line(t))
        .child(foot);
    // `--oa-shadow-2`: a ring outside the border and a soft shadow, on their own element so
    // the card's clip does not cut them off.
    let alpha = if s.is_dark(system_dark) { 0.40 } else { 0.06 };
    let card = col()
        .key("switch-card-ring")
        .w_full()
        .max_w(442.0)
        .padding(1.0)
        .radius(RADIUS_LG + 1.0)
        .border(1.0, t.border_strong)
        .shadow(4.0, 14.0, Color::BLACK.alpha(alpha))
        .child(card);

    col()
        .key("switch-screen")
        .w_full()
        .h_full()
        .fill(t.chrome)
        .child(titlebar(t))
        .child(
            col()
                .key("switch-stage")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .px(16.0)
                .py(28.0)
                .center()
                .scroll(ScrollSpec::default())
                .child(card),
        )
}
