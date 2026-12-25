//! Canonical Open Artifacts Studio design tokens ported 1:1 from `packages/ui/src/tokens/tokens.css`,
//! `apps/desktop/src/renderer/styles/chrome.css`, and `apps/desktop/src/renderer/components/instances.css`.

use rune::Color;
use rune::tok::TextStyle;

/// Studio palette resolved for light or dark mode.
#[derive(Clone, Copy, Debug)]
pub struct StudioTheme {
    pub bg: Color,
    pub chrome: Color,
    pub surface: Color,
    pub surface_2: Color,
    pub sunken: Color,
    pub divider: Color,
    pub border: Color,
    pub border_strong: Color,
    pub text: Color,
    pub text_2: Color,
    pub text_muted: Color,
    pub accent: Color,
    pub accent_fg: Color,
    pub accent_soft: Color,
    pub accent_text: Color,
    pub success: Color,
    pub success_fg: Color,
    pub success_soft: Color,
    pub danger: Color,
    pub danger_soft: Color,
    pub warning: Color,
    pub warning_soft: Color,
    pub amber: Color,
    pub scrim: Color,
    pub shadow_color: Color,
}

impl StudioTheme {
    pub fn resolve(dark: bool) -> Self {
        if dark {
            Self {
                bg: hex(0x13, 0x15, 0x18),
                chrome: hex(0x17, 0x19, 0x1d),
                surface: hex(0x1c, 0x1f, 0x23),
                surface_2: hex(0x21, 0x24, 0x29),
                sunken: hex(0x18, 0x1a, 0x1e),
                divider: hex(0x2c, 0x30, 0x37),
                border: hex(0x3b, 0x41, 0x4a),
                border_strong: hex(0x67, 0x6e, 0x78),
                text: hex(0xe9, 0xeb, 0xee),
                text_2: hex(0xb7, 0xbd, 0xc6),
                text_muted: hex(0x90, 0x97, 0xa1),
                accent: hex(0x7f, 0x9c, 0xff),
                accent_fg: hex(0xa3, 0xb8, 0xff),
                accent_soft: hex(0x1f, 0x2a, 0x4a),
                accent_text: hex(0x13, 0x15, 0x18),
                success: hex(0x5b, 0xc7, 0x7f),
                success_fg: hex(0x6f, 0xd0, 0x8f),
                success_soft: hex(0x17, 0x30, 0x22),
                danger: hex(0xff, 0x7f, 0x6b),
                danger_soft: hex(0x3a, 0x1e, 0x1a),
                warning: hex(0xe7, 0xb4, 0x4f),
                warning_soft: hex(0x35, 0x29, 0x14),
                amber: hex(0xf5, 0x9e, 0x0b),
                scrim: Color::BLACK.alpha(0.60),
                shadow_color: Color::BLACK.alpha(0.42),
            }
        } else {
            Self {
                bg: hex(0xee, 0xf0, 0xf3),
                chrome: hex(0xf5, 0xf6, 0xf8),
                surface: hex(0xff, 0xff, 0xff),
                surface_2: hex(0xf6, 0xf7, 0xf9),
                sunken: hex(0xec, 0xee, 0xf1),
                divider: hex(0xe0, 0xe3, 0xe8),
                border: hex(0xbe, 0xc4, 0xcd),
                border_strong: hex(0x84, 0x8b, 0x95),
                text: hex(0x15, 0x18, 0x1c),
                text_2: hex(0x45, 0x4c, 0x56),
                text_muted: hex(0x5f, 0x66, 0x70),
                accent: hex(0x23, 0x50, 0xd0),
                accent_fg: hex(0x1d, 0x45, 0xb8),
                accent_soft: hex(0xe7, 0xed, 0xfc),
                accent_text: hex(0xff, 0xff, 0xff),
                success: hex(0x15, 0x7a, 0x3a),
                success_fg: hex(0x15, 0x7a, 0x3a),
                success_soft: hex(0xe3, 0xf3, 0xe8),
                danger: hex(0xbe, 0x2f, 0x1c),
                danger_soft: hex(0xfb, 0xe7, 0xe3),
                warning: hex(0x8a, 0x5a, 0x00),
                warning_soft: hex(0xfb, 0xf0, 0xd9),
                amber: hex(0xd9, 0x77, 0x06),
                scrim: Color::BLACK.alpha(0.32),
                shadow_color: Color::srgb_u8(20, 24, 30).alpha(0.08),
            }
        }
    }

    /// Monogram badge background matching `.oa-inst-mark` (`m0`–`m3` in `instances.css`).
    pub fn instance_mark_color(index: usize) -> Color {
        match index % 4 {
            0 => hex(0x33, 0x5d, 0xbb),
            1 => hex(0x14, 0x75, 0x64),
            2 => hex(0x8c, 0x4f, 0x81),
            _ => hex(0x78, 0x55, 0x29),
        }
    }
}

#[inline]
pub fn hex(r: u8, g: u8, b: u8) -> Color {
    Color::srgb_u8(r, g, b)
}

/// Standard Studio typography scale (`--oa-text-*`).
pub mod fonts {
    use super::TextStyle;

    pub const XS: TextStyle = TextStyle::new(11.5, 400.0);
    pub const XS_MEDIUM: TextStyle = TextStyle::new(11.5, 500.0);
    pub const XS_SEMI: TextStyle = TextStyle::new(11.5, 600.0);
    pub const SM: TextStyle = TextStyle::new(13.0, 400.0);
    pub const SM_MEDIUM: TextStyle = TextStyle::new(13.0, 500.0);
    pub const SM_SEMI: TextStyle = TextStyle::new(13.0, 600.0);
    pub const MD: TextStyle = TextStyle::new(14.0, 400.0);
    pub const MD_SEMI: TextStyle = TextStyle::new(14.0, 600.0);
    pub const LG_SEMI: TextStyle = TextStyle::new(16.0, 600.0);
    pub const XL_SEMI: TextStyle = TextStyle::new(20.0, 600.0);
    pub const MONO_XS: TextStyle = TextStyle::new(11.0, 500.0).mono();
    pub const MONO_SM: TextStyle = TextStyle::new(12.0, 400.0).mono();
    pub const BADGE_INITIAL: TextStyle = TextStyle::new(10.0, 600.0);
    pub const BADGE_INITIAL_MD: TextStyle = TextStyle::new(12.0, 600.0);
}

/// Studio radii and layout constants (`chrome.css` / `instances.css`).
pub const TITLEBAR_HEIGHT: f32 = 40.0;
pub const RADIUS_SM: f32 = 4.0;
pub const RADIUS_MD: f32 = 6.0;
pub const RADIUS_LG: f32 = 8.0;
pub const RADIUS_POPOVER: f32 = 10.0;
pub const RADIUS_MODAL: f32 = 12.0;

pub fn mac_light_red() -> Color {
    hex(0xff, 0x5f, 0x57)
}

pub fn mac_light_yellow() -> Color {
    hex(0xfe, 0xbc, 0x2e)
}

pub fn mac_light_green() -> Color {
    hex(0x28, 0xc8, 0x40)
}
