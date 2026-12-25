//! Colours: which values are one, how each is written one way, and what is
//! seen where one lies over another.

use std::borrow::Cow;
use std::fmt::Write as _;

use crate::css::{angle, function, length, parts, percentage, plain_number};

/// The spaces of `color()`.
const COLOUR_SPACES: &[&str] = &[
    "srgb",
    "srgb-linear",
    "display-p3",
    "a98-rgb",
    "prophoto-rgb",
    "rec2020",
    "xyz",
    "xyz-d50",
    "xyz-d65",
];

/// Colours the reader's system sets.
const SYSTEM_COLOURS: &[&str] = &[
    "accentcolor",
    "accentcolortext",
    "activeborder",
    "activecaption",
    "activetext",
    "appworkspace",
    "background",
    "buttonborder",
    "buttonface",
    "buttonhighlight",
    "buttonshadow",
    "buttontext",
    "captiontext",
    "field",
    "fieldtext",
    "graytext",
    "highlight",
    "highlighttext",
    "inactiveborder",
    "inactivecaption",
    "inactivecaptiontext",
    "infobackground",
    "infotext",
    "linktext",
    "mark",
    "marktext",
    "menu",
    "menutext",
    "scrollbar",
    "selecteditem",
    "selecteditemtext",
    "threeddarkshadow",
    "threedface",
    "threedhighlight",
    "threedlightshadow",
    "threedshadow",
    "visitedtext",
    "windowframe",
];

/// A colour with no alpha, which shows what is behind it.
pub(crate) const TRANSPARENT: &str = "transparent";

/// What is behind the text.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) enum Background {
    /// The page itself, which is white; text in no colour of its own shows.
    #[default]
    Page,
    /// An image, or a colour that cannot be read.
    Unknown,
    Solid(String),
    /// A colour seen through, mixed with what is behind it.
    Mixed(String),
}

impl Background {
    /// A colour that covers what is behind it, as [`normal_color`] writes it.
    pub(crate) fn solid(colour: Option<String>) -> Self {
        match colour {
            Some(colour) if colour.starts_with('#') => Self::Solid(colour),
            _ => Self::Unknown,
        }
    }
}

/// The red, green and blue of `#rrggbb`.
fn channels(colour: &str) -> Option<[f64; 3]> {
    let channel = |at: usize| {
        let two = colour.get(at..at + 2)?;
        u8::from_str_radix(two, 16).ok().map(f64::from)
    };
    Some([channel(1)?, channel(3)?, channel(5)?])
}

/// Whether the text is the colour of what is behind it, or has no colour.
pub(crate) fn same_colour(color: Option<&str>, background: &Background) -> bool {
    let Some(color) = color else { return false };
    match background {
        _ if color == TRANSPARENT => true,
        Background::Solid(behind) => color == behind,
        // A twentieth of the range is not seen, as for `opacity`.
        Background::Mixed(behind) => match (channels(color), channels(behind)) {
            (Some(text), Some(behind)) => {
                text.iter().zip(behind).all(|(a, b)| (a - b).abs() <= 13.0)
            }
            _ => false,
        },
        Background::Page | Background::Unknown => false,
    }
}

/// How much of a colour covers what is behind it, from 0 to 1.
fn alpha(value: &str) -> f64 {
    if let Some(hex) = value.strip_prefix('#') {
        let (alpha, all) = match hex.len() {
            4 => (hex.get(3..), 15.0),
            8 => (hex.get(6..), 255.0),
            _ => return 1.0,
        };
        return alpha
            .and_then(|alpha| u8::from_str_radix(alpha, 16).ok())
            .map_or(1.0, |alpha| f64::from(alpha) / all);
    }
    let Some((_, inside)) = value.split_once('(') else {
        return if value == "transparent" { 0.0 } else { 1.0 };
    };
    let inside = inside.trim_end_matches(')');
    let last = match inside.rsplit_once(" / ") {
        Some((_, last)) => Some(last),
        None => inside.split(',').nth(3),
    };
    match last.map(|last| (last, length(last))) {
        Some(("none", _)) => 0.0,
        Some((_, Some((number, unit)))) => {
            (if unit == "%" { number / 100.0 } else { number }).clamp(0.0, 1.0)
        }
        _ => 1.0,
    }
}

/// What is seen where `colour` lies over what is `behind` it.
pub(crate) fn laid_over(colour: &str, behind: &Background) -> Background {
    let alpha = alpha(colour);
    let solid = normal_color(colour);
    if solid.is_empty() || alpha >= 1.0 {
        return Background::solid(Some(solid));
    }
    if alpha <= 0.0 || solid == TRANSPARENT {
        return behind.clone();
    }
    let under = match behind {
        Background::Page => Some([255.0; 3]),
        Background::Solid(behind) | Background::Mixed(behind) => channels(behind),
        Background::Unknown => None,
    };
    match (under, channels(&solid)) {
        (Some(under), Some(over)) => {
            let mut seen = "#".to_string();
            for (under, over) in under.iter().zip(over) {
                let channel = over * alpha + under * (1.0 - alpha);
                let _ = write!(seen, "{:02x}", channel.round() as u8);
            }
            Background::Mixed(seen)
        }
        // Over what is not known, one that lets much of it through leaves it so.
        _ if alpha >= 0.8 => Background::solid(Some(solid)),
        _ => Background::Unknown,
    }
}

/// The colour an HTML attribute sets, which `ffffff` without its `#` does too.
pub(crate) fn attribute_color(value: &str) -> String {
    let value = value.trim();
    if value.len() == 6 && value.chars().all(|c| c.is_ascii_hexdigit()) {
        return format!("#{}", value.to_ascii_lowercase());
    }
    normal_color(value)
}

/// Colours written one way: `#fff`, `#FFFFFF`, `white` and `rgb(255,255,255)`
/// are one colour; a colour with no alpha is [`TRANSPARENT`].
pub(crate) fn normal_color(value: &str) -> String {
    let value = value.trim().to_ascii_lowercase();
    // A `background` shorthand: its first word.
    let first = value.split_whitespace().next().unwrap_or_default();
    if first == TRANSPARENT {
        return TRANSPARENT.to_string();
    }
    if let Ok((red, green, blue)) = cssparser::color::parse_named_color(first) {
        return format!("#{red:02x}{green:02x}{blue:02x}");
    }
    if let Some(hex) = first.strip_prefix('#') {
        // Only hexadecimal digits make a colour; anything else, which can
        // be any character at all, is not one.
        if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return String::new();
        }
        return match hex.len() {
            3 => format!("#{}", hex.chars().flat_map(|c| [c, c]).collect::<String>()),
            4 if hex.ends_with('0') => TRANSPARENT.to_string(),
            4 => format!(
                "#{}",
                hex[..3].chars().flat_map(|c| [c, c]).collect::<String>()
            ),
            6 => format!("#{hex}"),
            8 if hex.ends_with("00") => TRANSPARENT.to_string(),
            8 => format!("#{}", &hex[..6]),
            _ => String::new(),
        };
    }
    let Some((name, inner)) = value
        .split_once('(')
        .and_then(|(name, rest)| Some((name, rest.split(')').next()?)))
    else {
        return String::new();
    };
    let parts: Vec<(f64, bool)> = inner
        .split([',', ' ', '/'])
        .filter(|part| !part.is_empty())
        .map_while(|part| {
            if part == "none" {
                return Some((0.0, false));
            }
            let (number, unit) = length(part)?;
            // An angle in degrees.
            let one = match unit.as_str() {
                "turn" => 360.0,
                "rad" => 180.0 / std::f64::consts::PI,
                "grad" => 0.9,
                _ => 1.0,
            };
            Some((number * one, unit == "%"))
        })
        .collect();
    if parts.get(3).is_some_and(|(alpha, _)| *alpha <= 0.0) {
        return TRANSPARENT.to_string();
    }
    let [first, second, third, ..] = parts[..] else {
        return String::new();
    };
    let channels = match name {
        "rgb" | "rgba" => [first, second, third].map(|(number, percent)| {
            if percent {
                number / 100.0
            } else {
                number / 255.0
            }
        }),
        "hsl" | "hsla" => {
            let (saturation, lightness) = (
                (second.0 / 100.0).clamp(0.0, 1.0),
                (third.0 / 100.0).clamp(0.0, 1.0),
            );
            let spread = saturation * lightness.min(1.0 - lightness);
            [0.0, 8.0, 4.0].map(|offset| {
                let at = (offset + first.0 / 30.0).rem_euclid(12.0);
                lightness - spread * (at - 3.0).min(9.0 - at).clamp(-1.0, 1.0)
            })
        }
        _ => return String::new(),
    };
    channels.iter().fold("#".to_string(), |mut out, channel| {
        let _ = write!(
            out,
            "{:02x}",
            (channel * 255.0).round().clamp(0.0, 255.0) as u8
        );
        out
    })
}

/// A colour, with one that has a name in hexadecimal.
pub(crate) fn colour(value: &str) -> Option<Cow<'_, str>> {
    if let Ok((red, green, blue)) = cssparser::color::parse_named_color(value) {
        return Some(Cow::Owned(format!("#{red:02x}{green:02x}{blue:02x}")));
    }
    // A page's own colours, unless the reader changed them.
    match value {
        "canvas" | "window" => return Some(Cow::Borrowed("#ffffff")),
        "canvastext" | "windowtext" => return Some(Cow::Borrowed("#000000")),
        _ => {}
    }
    (is_colour(value) || unresolved(value)).then_some(Cow::Borrowed(value))
}

/// Whether a value is a colour that only the reader's browser knows.
fn unresolved(value: &str) -> bool {
    let Some((name, inside)) = value
        .strip_suffix(')')
        .and_then(|value| value.split_once('('))
    else {
        return SYSTEM_COLOURS.contains(&value);
    };
    let all: Vec<&str> = parts(inside, ',').collect();
    let has_colour = |part: &str| parts(part, ' ').any(|word| colour(word).is_some());
    match (name, &all[..]) {
        ("light-dark", [light, dark]) => colour(light).is_some() && colour(dark).is_some(),
        ("color-mix", [space, one, other]) => {
            space.starts_with("in ") && has_colour(one) && has_colour(other)
        }
        ("color", [one]) => {
            let mut words = one.split(' ');
            words
                .next()
                .is_some_and(|space| COLOUR_SPACES.contains(&space))
                && (3..=5).contains(&words.clone().count())
                && words.all(|word| {
                    matches!(word, "/" | "none") || plain_number(word) || percentage(word)
                })
        }
        _ => false,
    }
}

/// Whether a value is a colour with no name of its own.
fn is_colour(value: &str) -> bool {
    if let Some(hex) = value.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit());
    }
    let Some((name, inside)) = function(value) else {
        return matches!(value, "transparent" | "currentcolor");
    };
    let alpha = |value: &str| plain_number(value) || percentage(value);
    let hue = |value: &str| plain_number(value) || angle(value);
    // With commas, as every browser reads it.
    if inside.contains(',') {
        let channels: Vec<&str> = inside.split(',').collect();
        return matches!(channels.len(), 3 | 4)
            && channels.get(3).is_none_or(|last| alpha(last))
            && match name {
                "rgb" | "rgba" => {
                    channels[..3].iter().all(|channel| plain_number(channel))
                        || channels[..3].iter().all(|channel| percentage(channel))
                }
                "hsl" | "hsla" => {
                    hue(channels[0]) && percentage(channels[1]) && percentage(channels[2])
                }
                _ => false,
            };
    }
    let (channels, last) = match inside.split_once(" / ") {
        Some((channels, last)) => (channels, Some(last)),
        None => (inside, None),
    };
    let channels: Vec<&str> = channels.split(' ').collect();
    let [first, second, third] = channels[..] else {
        return false;
    };
    let any = |value: &str| value == "none" || alpha(value);
    last.is_none_or(any)
        && match name {
            "rgb" | "rgba" | "lab" | "oklab" => any(first) && any(second) && any(third),
            "hsl" | "hsla" | "hwb" => {
                (first == "none" || hue(first))
                    && [second, third]
                        .iter()
                        .all(|part| *part == "none" || percentage(part))
            }
            "lch" | "oklch" => any(first) && any(second) && (third == "none" || hue(third)),
            _ => false,
        }
}
