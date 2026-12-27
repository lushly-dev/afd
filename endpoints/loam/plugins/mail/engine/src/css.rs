//! A message's style declarations, split as CSS splits them. A declaration
//! is kept when the engine knows a browser takes its value; one it does not
//! know replaces nothing. What a value means for the text is `html.rs`'s.
//!
//! A value is written one way before it is read: its tokens with one space
//! between two of them, none beside a comma or inside a bracket, numbers in
//! decimals, and strings and addresses left empty.

use std::borrow::Cow;

use cssparser::{Delimiter, ParseError, Parser, Token};

use crate::colour::colour;

/// One declaration: its value, and whether it is `!important`.
#[derive(Debug, Clone)]
pub(crate) struct Declared {
    pub(crate) value: String,
    pub(crate) important: bool,
}

/// Font sizes by name, which do not depend on the parent's.
pub(crate) const SIZE_NAMES: &[&str] = &[
    "xx-small",
    "x-small",
    "small",
    "medium",
    "large",
    "x-large",
    "xx-large",
    "xxx-large",
    "initial",
];

/// Values every property takes.
pub(crate) const ANY_PROPERTY: &[&str] = &["inherit", "initial", "unset", "revert", "revert-layer"];

/// The units of a length, and the percentage.
const LENGTHS: &[&str] = &[
    "%", "px", "pt", "pc", "in", "cm", "mm", "q", "em", "rem", "ex", "rex", "ch", "rch", "cap",
    "rcap", "ic", "ric", "lh", "rlh", "vw", "vh", "vmin", "vmax", "vi", "vb", "svw", "svh", "lvw",
    "lvh", "dvw", "dvh", "cqw", "cqh", "cqi", "cqb", "cqmin", "cqmax",
];

const ANGLES: &[&str] = &["deg", "rad", "grad", "turn"];

/// Every value of `display` that is one word.
const DISPLAYS: &[&str] = &[
    "none",
    "contents",
    "block",
    "inline",
    "inline-block",
    "flex",
    "inline-flex",
    "-webkit-flex",
    "-webkit-inline-flex",
    "-webkit-box",
    "-webkit-inline-box",
    "grid",
    "inline-grid",
    "flow-root",
    "list-item",
    "table",
    "inline-table",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
    "table-row",
    "table-cell",
    "table-column-group",
    "table-column",
    "table-caption",
    "ruby",
    "ruby-text",
    "math",
];

/// Words of a `background` that has an image, besides its colours and lengths.
const BACKGROUNDS: &[&str] = &[
    "none",
    "repeat",
    "repeat-x",
    "repeat-y",
    "no-repeat",
    "space",
    "round",
    "scroll",
    "fixed",
    "local",
    "left",
    "right",
    "top",
    "bottom",
    "center",
    "cover",
    "contain",
    "auto",
    "border-box",
    "padding-box",
    "content-box",
    "text",
    "/",
];

/// `property: value; ...` as pairs, properties and values in lower case,
/// with `!important` read off the value, `font` read for the size it sets,
/// `background` for its colour and whether it has an image, and `overflow`
/// for each way.
pub(crate) fn parse_declarations(text: &str) -> Vec<(String, Declared)> {
    let mut parser = Parser::new(text);
    let mut found = Vec::new();
    while !parser.is_exhausted() {
        // A rule with an `@` ends at its block, or at a semicolon.
        let start = parser.state();
        if matches!(parser.next(), Ok(Token::AtKeyword(_))) {
            while !matches!(
                parser.next(),
                Ok(Token::Semicolon | Token::CurlyBracketBlock) | Err(_)
            ) {}
            continue;
        }
        parser.reset(&start);
        // An error skips to the next declaration, as a browser does.
        let Ok((mut property, mut value)) =
            parser.parse_until_after(Delimiter::Semicolon, |parser| {
                let property = parser.expect_ident()?.to_ascii_lowercase();
                parser.expect_colon()?;
                let mut value = String::new();
                css_text(parser, &mut value, 0)?;
                Ok::<_, ParseError<()>>((property, value.to_ascii_lowercase()))
            })
        else {
            continue;
        };
        let important = value.ends_with(" ! important");
        if important {
            value.truncate(value.len() - " ! important".len());
        }
        // Arithmetic on one length is that length.
        let mut value = value.as_str();
        if let Some(("calc", inner)) = function(value)
            && number(inner, LENGTHS)
                .is_some_and(|(_, unit)| !unit.is_empty() || property == "opacity")
        {
            value = inner;
        }
        if property == "background" {
            let both = if ANY_PROPERTY.contains(&value) {
                Some((value.to_string(), value))
            } else {
                background(value)
            };
            if let Some((colour, image)) = both {
                for (property, value) in [
                    ("background-color", colour),
                    ("background-image", image.to_string()),
                ] {
                    found.push((property.to_string(), Declared { value, important }));
                }
            }
            continue;
        }
        if property == "overflow" {
            if ANY_PROPERTY.contains(&value) || taken("overflow", value).is_some() {
                let (across, down) = value.split_once(' ').unwrap_or((value, value));
                for (property, value) in [("overflow-x", across), ("overflow-y", down)] {
                    let value = value.to_string();
                    found.push((property.to_string(), Declared { value, important }));
                }
            }
            continue;
        }
        let value = if property == "font" {
            property = "font-size".to_string();
            shorthand_size(value).map(Cow::Borrowed)
        } else if ANY_PROPERTY.contains(&value) {
            Some(Cow::Borrowed(value))
        } else {
            taken(&property, value)
        };
        if let Some(value) = value {
            let value = value.into_owned();
            found.push((property, Declared { value, important }));
        }
    }
    found
}

/// Writes the rest of a value to `out` as the module says.
fn css_text(parser: &mut Parser<'_>, out: &mut String, depth: usize) -> Result<(), ParseError<()>> {
    // Larger than any page; it keeps an infinite number a number.
    // Zero times a power too large to hold is zero.
    let decimal = |value: f32| match value {
        value if value.is_nan() || value == 0.0 => "0".to_string(),
        value => value.clamp(-1e9, 1e9).to_string(),
    };
    // Whether white space came before this token, and must come after the last.
    let (mut parted, mut to_part) = (false, false);
    while let Ok(token) = parser.next_including_whitespace_and_comments() {
        let token = token.clone();
        match token {
            Token::WhiteSpace(_) => {
                (parted, to_part) = (true, false);
                continue;
            }
            Token::Comment(_) => continue,
            _ if to_part => return Err(ParseError::custom(())),
            Token::Comma => {
                out.push(',');
                parted = false;
                continue;
            }
            _ => {}
        }
        if !(out.is_empty() || out.ends_with(['(', ','])) {
            out.push(' ');
        }
        match &token {
            Token::Number { value, .. } => out.push_str(&decimal(*value)),
            Token::Percentage {
                unit_value,
                int_value,
                ..
            } => {
                match int_value {
                    Some(whole) => out.push_str(&whole.to_string()),
                    None => out.push_str(&decimal(unit_value * 100.0)),
                }
                out.push('%');
            }
            Token::Dimension { value, unit, .. }
                if unit.chars().all(|c| c.is_ascii_alphabetic()) =>
            {
                out.push_str(&decimal(*value));
                out.push_str(unit);
            }
            Token::QuotedString(_) => out.push_str("\"\""),
            Token::UnquotedUrl(_) => out.push_str("url()"),
            Token::Function(name) if name.eq_ignore_ascii_case("url") => {
                parser.parse_nested_block(|inner| {
                    inner.expect_string()?;
                    inner.expect_exhausted()?;
                    Ok::<_, ParseError<()>>(())
                })?;
                out.push_str("url()");
            }
            Token::Function(name) if depth < 8 && plain(name) => {
                out.push_str(name);
                out.push('(');
                parser.parse_nested_block(|inner| css_text(inner, out, depth + 1))?;
                out.push(')');
            }
            // A name with other characters in it is no word the engine knows.
            Token::Ident(name) => out.push_str(if plain(name) { name } else { "_" }),
            Token::Hash(name) | Token::IDHash(name)
                if name.chars().all(|c| c.is_ascii_alphanumeric()) =>
            {
                out.push('#');
                out.push_str(name);
            }
            // In arithmetic these two stand between white space.
            Token::Delim(sign @ ('+' | '-')) if parted => {
                out.push(*sign);
                to_part = true;
            }
            Token::Delim(mark @ ('/' | '!' | '*')) => out.push(*mark),
            _ => return Err(ParseError::custom(())),
        }
        parted = false;
    }
    if to_part {
        return Err(ParseError::custom(()));
    }
    Ok(())
}

/// Adds each address a style sheet or a declaration would load to `found`,
/// up to `most` of them: what `url()` and an image function name, and what
/// `@import` does.
pub(crate) fn addresses(text: &str, most: usize, found: &mut Vec<String>) {
    named_in(&mut Parser::new(text), false, most, found, 0);
}

/// The addresses in the rest of `parser`. In `loads`, a string is one.
fn named_in(
    parser: &mut Parser<'_>,
    loads: bool,
    most: usize,
    found: &mut Vec<String>,
    depth: usize,
) {
    // Whether the token before was `@import`, whose string is an address.
    let mut import = false;
    while let Ok(token) = parser.next().cloned() {
        let inside = match &token {
            Token::UnquotedUrl(address) if found.len() < most => {
                found.push(crate::html::cut_text(address, 2048).to_string());
                None
            }
            Token::QuotedString(address) if (loads || import) && found.len() < most => {
                found.push(crate::html::cut_text(address, 2048).to_string());
                None
            }
            Token::Function(name) => Some(
                ["url", "src", "image", "image-set", "-webkit-image-set"]
                    .iter()
                    .any(|loader| name.eq_ignore_ascii_case(loader)),
            ),
            Token::ParenthesisBlock | Token::SquareBracketBlock | Token::CurlyBracketBlock => {
                Some(false)
            }
            _ => None,
        };
        import = matches!(&token, Token::AtKeyword(name) if name.eq_ignore_ascii_case("import"));
        // A block not read here is skipped by the next token.
        if let Some(loads) = inside
            && depth < 32
        {
            let _ = parser.parse_nested_block(|inner| {
                named_in(inner, loads, most, found, depth + 1);
                Ok::<_, ParseError<()>>(())
            });
        }
    }
}

/// Whether a name has only the characters that CSS writes as they are.
fn plain(name: &str) -> bool {
    name != "-"
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || !c.is_ascii() || matches!(c, '-' | '_'))
        && !name
            .trim_start_matches('-')
            .starts_with(|c: char| c.is_ascii_digit())
}

/// The number at the start of a value, and its unit: `0`, `1px`, `-9999px`.
pub(crate) fn length(value: &str) -> Option<(f64, String)> {
    let end = value
        .char_indices()
        .find(|(at, c)| !(c.is_ascii_digit() || *c == '.' || (*at == 0 && *c == '-')))
        .map_or(value.len(), |(at, _)| at);
    let number = value[..end].parse().ok()?;
    let unit = value[end..]
        .chars()
        .take_while(|c| c.is_ascii_alphabetic() || *c == '%')
        .collect();
    Some((number, unit))
}

/// A number with no unit or one of `units`, when the value is that and
/// nothing else.
fn number(value: &str, units: &[&str]) -> Option<(f64, String)> {
    let (number, unit) = length(value)?;
    let digits = value.strip_suffix(unit.as_str())?;
    (digits.ends_with(|c: char| c.is_ascii_digit())
        && digits.parse::<f64>().is_ok()
        && (unit.is_empty() || units.contains(&unit.as_str())))
    .then_some((number, unit))
}

/// Whether a value is a length or a percentage: with a unit, or zero.
fn measure(value: &str) -> bool {
    number(value, LENGTHS).is_some_and(|(number, unit)| !unit.is_empty() || number == 0.0)
}

/// Whether a value is a number with no unit.
pub(crate) fn plain_number(value: &str) -> bool {
    number(value, &[]).is_some()
}

/// Whether a value is a percentage.
pub(crate) fn percentage(value: &str) -> bool {
    number(value, &["%"]).is_some_and(|(_, unit)| !unit.is_empty())
}

/// Whether a value is a length, and no percentage.
fn far(value: &str) -> bool {
    measure(value) && !percentage(value)
}

/// Whether a value is an angle, which may be zero with no unit.
pub(crate) fn angle(value: &str) -> bool {
    number(value, ANGLES).is_some_and(|(number, unit)| !unit.is_empty() || number == 0.0)
}

/// A value's parts between `mark`s that are inside no bracket.
pub(crate) fn parts(value: &str, mark: char) -> impl Iterator<Item = &str> + Clone {
    let mut depth = 0i32;
    value.split(move |c| {
        depth += i32::from(c == '(') - i32::from(c == ')');
        depth == 0 && c == mark
    })
}

/// The name of a function and what is inside it, when the value is one
/// function with no other inside.
pub(crate) fn function(value: &str) -> Option<(&str, &str)> {
    let (name, inside) = value.strip_suffix(')')?.split_once('(')?;
    (!inside.contains(['(', ')'])).then_some((name, inside))
}

/// Whether a word of a `background` is an image.
fn image(word: &str) -> bool {
    word == "url()"
        || (word.ends_with(')')
            && !word.ends_with("()")
            && word.split('(').next().is_some_and(|name| {
                let name = name.strip_prefix("-webkit-").unwrap_or(name);
                let name = name.strip_prefix("repeating-").unwrap_or(name);
                matches!(
                    name,
                    "linear-gradient"
                        | "radial-gradient"
                        | "conic-gradient"
                        | "gradient"
                        | "image-set"
                )
            }))
}

/// The colour a `background` sets, and `url()` when it has an image, `none`
/// when it has not.
fn background(value: &str) -> Option<(String, &'static str)> {
    let words = || parts(value, ',').flat_map(|layer| parts(layer, ' '));
    if words().any(image) {
        // The text is taken as shown over any image, so its layers are not
        // read closely.
        let layers = parts(value, ',').count();
        let once = parts(value, ',').enumerate().all(|(at, layer)| {
            let colours = parts(layer, ' ')
                .filter(|word| colour(word).is_some())
                .count();
            parts(layer, ' ')
                .filter(|word| image(word) || *word == "none")
                .count()
                <= 1
                && colours <= usize::from(at + 1 == layers)
        });
        return (once
            && words().all(|word| {
                image(word)
                    || BACKGROUNDS.contains(&word)
                    || colour(word).is_some()
                    || measure(word)
            }))
        .then(|| {
            let last = words().filter_map(colour).last();
            (last.unwrap_or(Cow::Borrowed("transparent")).into(), "url()")
        });
    }
    // One layer: each kind of word comes once, those of a kind together.
    let mut kinds: Vec<(u8, Vec<&str>)> = Vec::new();
    for word in parts(value, ' ') {
        let sized = kinds.last().is_some_and(|(kind, _)| *kind == b'/');
        let kind = match word {
            "/" => b'/',
            "cover" | "contain" | "auto" if sized => b'/',
            _ if sized
                && measure(word)
                && kinds.last().is_some_and(|(_, words)| words.len() < 3) =>
            {
                b'/'
            }
            "none" => b'n',
            "repeat" | "repeat-x" | "repeat-y" | "no-repeat" | "space" | "round" => b'r',
            "scroll" | "fixed" | "local" => b'a',
            "border-box" | "padding-box" | "content-box" => b'b',
            "left" | "right" | "top" | "bottom" | "center" => b'p',
            _ if measure(word) => b'p',
            _ if colour(word).is_some() => b'c',
            _ => return None,
        };
        match kinds.last_mut() {
            Some((last, words)) if *last == kind => words.push(word),
            last => {
                let follows = last.is_some_and(|(last, _)| *last == b'p');
                if (kind == b'/' && !follows) || kinds.iter().any(|(before, _)| *before == kind) {
                    return None;
                }
                kinds.push((kind, vec![word]));
            }
        }
    }
    let mut found = "transparent";
    for (kind, words) in &kinds {
        let good = match (kind, &words[..]) {
            (b'c', [one]) => {
                found = one;
                true
            }
            (b'n' | b'a', [_]) | (b'b' | b'r', [_]) | (b'b', [_, _]) => true,
            (b'r', [first, second]) => !first.contains("t-") && !second.contains("t-"),
            (b'p', place) => position(place),
            (b'/', ["/", "cover" | "contain"]) => true,
            (b'/', ["/", sizes @ ..]) => {
                matches!(sizes.len(), 1 | 2)
                    && sizes
                        .iter()
                        .all(|size| *size == "auto" || (measure(size) && !size.starts_with('-')))
            }
            _ => false,
        };
        if !good {
            return None;
        }
    }
    Some((colour(found)?.into_owned(), "none"))
}

/// Whether words are where a background's image goes.
fn position(words: &[&str]) -> bool {
    let across = |word: &str| matches!(word, "left" | "right");
    let down = |word: &str| matches!(word, "top" | "bottom");
    match words {
        [_] => true,
        [first, second] => {
            !(down(first) && measure(second) || measure(first) && across(second))
                && !(across(first) && across(second) || down(first) && down(second))
        }
        [first, by, second, and] => {
            measure(by)
                && measure(and)
                && (across(first) && down(second) || down(first) && across(second))
        }
        _ => false,
    }
}

/// `scale(0)` for a `transform` that shrinks what it applies to until it
/// cannot be read, `none` for any other a browser takes.
fn transform(value: &str) -> Option<&'static str> {
    let mut nothing = false;
    if value != "none" {
        for word in parts(value, ' ') {
            let (name, inside) = function(word)?;
            let arguments: Vec<&str> = inside.split(',').collect();
            let small = |by: &&str| {
                length(by).is_some_and(|(number, unit)| {
                    number.abs() <= if unit == "%" { 5.0 } else { 0.05 }
                })
            };
            let all = |fits: fn(&str) -> bool| arguments.iter().all(|argument| fits(argument));
            let good = match (name, arguments.len()) {
                ("scale", 1 | 2) | ("scalex" | "scaley", 1) => {
                    nothing |= arguments.iter().any(small);
                    all(|by| plain_number(by) || percentage(by))
                }
                ("scale3d", 3) => {
                    nothing |= arguments[..2].iter().any(small);
                    all(plain_number)
                }
                ("matrix", 6) => {
                    let by = |at: usize| length(arguments[at]).map_or(1.0, |(number, _)| number);
                    nothing |= (by(0) * by(3) - by(1) * by(2)).abs() <= 0.0025;
                    all(plain_number)
                }
                ("scalez", 1) | ("matrix3d", 16) => all(plain_number),
                ("rotate" | "rotatex" | "rotatey" | "rotatez" | "skewx" | "skewy", 1)
                | ("skew", 1 | 2) => all(angle),
                ("translate", 1 | 2) | ("translatex" | "translatey", 1) => all(measure),
                ("translatez", 1) => all(far),
                ("perspective", 1) => all(far) && !inside.starts_with('-'),
                ("translate3d", 3) => all(measure) && far(arguments[2]),
                _ => false,
            };
            if !good {
                return None;
            }
        }
    }
    Some(if nothing { "scale(0)" } else { "none" })
}

/// The sides of an `inset()`: top, right, bottom and left.
fn inset(value: &str) -> Option<[&str; 4]> {
    let ("inset", inside) = function(value)? else {
        return None;
    };
    let sides: Vec<&str> = inside.split(' ').collect();
    if !sides.iter().all(|side| measure(side)) {
        return None;
    }
    match sides[..] {
        [all] => Some([all; 4]),
        [down, across] => Some([down, across, down, across]),
        [top, across, bottom] => Some([top, across, bottom, across]),
        [top, right, bottom, left] => Some([top, right, bottom, left]),
        _ => None,
    }
}

/// Whether a `clip-path` cuts from two facing sides all there is.
fn inset_shows_nothing(value: &str) -> bool {
    let percent = |side: &str| match length(side) {
        Some((number, unit)) if unit == "%" => number,
        _ => 0.0,
    };
    inset(value).is_some_and(|[top, right, bottom, left]| {
        percent(top) + percent(bottom) >= 100.0 || percent(right) + percent(left) >= 100.0
    })
}

/// The value a browser takes of a property that `html.rs` reads for whether
/// text shows, or `None`. Of a length with no unit, which only some documents
/// take, it is the one that hides that counts.
///
/// A value that hides is taken when only the rest of it is unknown.
fn taken<'a>(property: &str, value: &'a str) -> Option<Cow<'a, str>> {
    let length = number(value, LENGTHS);
    let not_negative = || measure(value) && !value.starts_with('-');
    let contents = matches!(value, "min-content" | "max-content" | "fit-content");
    let good = match property {
        "font-size" => {
            SIZE_NAMES.contains(&value)
                || matches!(value, "larger" | "smaller" | "math")
                || not_negative()
                || length.is_some_and(|(number, _)| (0.0..2.0).contains(&number))
        }
        "display" => DISPLAYS.contains(&value),
        "visibility" => matches!(value, "visible" | "hidden" | "collapse"),
        "overflow" | "overflow-x" | "overflow-y" => {
            let mut words = value.split(' ');
            words.clone().count() <= if property == "overflow" { 2 } else { 1 }
                && words.all(|word| {
                    matches!(
                        word,
                        "visible" | "hidden" | "clip" | "scroll" | "auto" | "overlay"
                    )
                })
        }
        "opacity" => number(value, &["%"]).is_some(),
        "height" | "width" | "min-height" | "min-width" => {
            not_negative() || value == "auto" || contents
        }
        "padding" => {
            value.split(' ').count() <= 4
                && value
                    .split(' ')
                    .all(|side| measure(side) && !side.starts_with('-'))
        }
        "padding-bottom" | "padding-right" => not_negative(),
        "max-height" | "max-width" => not_negative() || value == "none" || contents,
        "left" | "top" | "margin-left" | "margin-top" | "text-indent" => {
            measure(value)
                || length.is_some_and(|(number, _)| number <= -500.0)
                || (value == "auto" && property != "text-indent")
        }
        "position" => matches!(
            value,
            "static" | "relative" | "absolute" | "fixed" | "sticky" | "-webkit-sticky"
        ),
        "float" => matches!(value, "none" | "left" | "right"),
        "color" | "background-color" => return colour(value),
        "background-image" => {
            let mut layers = parts(value, ',');
            if !layers.clone().all(|layer| layer == "none" || image(layer)) {
                return None;
            }
            return Some(Cow::Borrowed(if layers.any(image) {
                "url()"
            } else {
                "none"
            }));
        }
        "transform" => {
            let first = || parts(value, ' ').next().and_then(transform);
            return transform(value)
                .or_else(|| first().filter(|first| *first == "scale(0)"))
                .map(Cow::Borrowed);
        }
        "clip" => {
            value == "auto"
                || value.starts_with("rect(0")
                || function(value).is_some_and(|(name, inside)| {
                    let mark = if inside.contains(',') { ',' } else { ' ' };
                    name == "rect"
                        && inside.split(mark).count() == 4
                        && inside.split(mark).all(|side| side == "auto" || far(side))
                })
        }
        "clip-path" => {
            if inset_shows_nothing(value) || value.starts_with("inset(50%") {
                return Some(Cow::Borrowed("inset(50%)"));
            }
            value == "none" || inset(value).is_some()
        }
        _ => true,
    };
    good.then_some(Cow::Borrowed(value))
}

/// The size a `font` shorthand sets, or `None` when a browser drops it: style,
/// variant, weight and width, the size, perhaps `/` and a line height, and
/// the families.
fn shorthand_size(value: &str) -> Option<&str> {
    if ANY_PROPERTY.contains(&value) {
        return Some(value);
    }
    if matches!(
        value,
        "caption" | "icon" | "menu" | "message-box" | "small-caption" | "status-bar"
    ) {
        return Some("medium");
    }
    let next = |rest: &'_ str| -> (usize, usize) {
        let end = parts(rest, ' ').next().map_or(0, str::len);
        (end, (end + 1).min(rest.len()))
    };
    // Each kind of word before the size comes once; `normal` stands for any.
    let mut kinds = Vec::new();
    let mut rest = value;
    let mut before = "";
    loop {
        let (end, start) = next(rest);
        let (word, after) = (&rest[..end], &rest[start..]);
        let kind = match word {
            "normal" => "",
            "italic" | "oblique" => "style",
            "small-caps" => "variant",
            "bold" | "bolder" | "lighter" => "weight",
            "ultra-condensed" | "extra-condensed" | "condensed" | "semi-condensed"
            | "semi-expanded" | "expanded" | "extra-expanded" | "ultra-expanded" => "width",
            // An angle is part of `oblique`.
            _ if before == "oblique"
                && number(word, &["deg"])
                    .is_some_and(|(by, unit)| !unit.is_empty() && by.abs() <= 90.0) =>
            {
                (before, rest) = (word, after);
                continue;
            }
            _ if number(word, &[]).is_some_and(|(weight, _)| (1.0..=1000.0).contains(&weight)) => {
                "weight"
            }
            _ => {
                let families = match after.strip_prefix("/ ") {
                    Some(line) => {
                        let (end, start) = next(line);
                        line_height(&line[..end]).then_some(&line[start..])?
                    }
                    None => after,
                };
                return (kinds.len() <= 4
                    && !ANY_PROPERTY.contains(&word)
                    && (measure(word) || !word.starts_with(|c: char| c.is_ascii_digit()))
                    && taken("font-size", word).is_some()
                    && families_are_named(families))
                .then_some(word);
            }
        };
        if !kind.is_empty() && kinds.contains(&kind) {
            return None;
        }
        kinds.push(kind);
        (before, rest) = (word, after);
    }
}

/// Whether a value is a line height: a number, a length, or a sum of lengths.
fn line_height(value: &str) -> bool {
    let sum = |inside: &str| {
        inside.split(' ').count() % 2 == 1
            && inside.split(' ').enumerate().all(|(at, term)| {
                if at % 2 == 1 {
                    matches!(term, "+" | "-")
                } else {
                    number(term, LENGTHS).is_some_and(|(_, unit)| !unit.is_empty())
                }
            })
    };
    value == "normal"
        || number(value, LENGTHS).is_some_and(|(number, _)| number >= 0.0)
        || function(value).is_some_and(|(name, inside)| name == "calc" && sum(inside))
}

/// Whether a list of font families is one: names of words, or in quotes.
fn families_are_named(families: &str) -> bool {
    families.split(',').all(|name| {
        name == "\"\""
            || (!name.is_empty()
                && !ANY_PROPERTY.contains(&name)
                && name.split(' ').all(|word| !word.is_empty() && plain(word)))
    })
}
