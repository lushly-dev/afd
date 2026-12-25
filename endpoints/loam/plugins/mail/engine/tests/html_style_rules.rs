//! Styles are read by CSS's own rules, and what they show is what is visible.

use loam_mail::html::read;

/// Whether the word in `html` is visible.
fn shown(html: &str) -> bool {
    let reading = read(html);
    assert_ne!(
        reading.visible.contains("Words"),
        reading.hidden.contains("Words"),
        "{html}: {reading:?}"
    );
    reading.visible.contains("Words")
}

fn styled(style: &str) -> String {
    let style = style.replace('"', "&quot;");
    format!("<p style=\"{style}\">Words</p>")
}

fn wrapped(style: &str) -> String {
    format!("<div style=\"font-size:0\">{}</div>", styled(style))
}

#[test]
fn a_font_shorthand_sets_the_size() {
    for style in [
        "font:13px Arial",
        "font:italic bold 13px/1.5 'Open Sans', Arial, sans-serif",
        "font:700 1rem/normal Arial",
        "font:13px / 20px Arial",
        "font-size:0;font:13px Arial",
        "font:caption",
        "font-size:calc(13px)",
        "font:13px'Arial'",
        "font:oblique 10deg 13px/calc(1em + 2px) 'Font, 1'",
        "font:13px 'a\"b'",
        "font:13px/calc(20px)Arial",
    ] {
        assert!(shown(&wrapped(style)), "{style}");
    }
    for style in [
        "font:0/0 a",
        "font:0 Arial",
        "font:bold 1px Arial",
        "font-size:13px;font:0/0 a",
        "font:13px a\\!important;font-size:0",
        "font:0/calc(1px + 1px) Arial",
        "font:0 'a\"b'",
        "font:0/0'Font, 1'",
    ] {
        assert!(!shown(&styled(style)), "{style}");
        assert!(!shown(&wrapped(style)), "{style}");
    }
    // With no family, no unit or an unknown line height it sets nothing.
    for style in [
        "font:13px",
        "font:13 Arial",
        "font:13px/x Arial",
        "font:bold bold 13px Arial",
        "font:10deg 13px Arial",
        "font:13px Arial !x",
        "font:0.5 Arial",
        "font:13px 5",
        "font:13px -5",
        "font:13px -",
        "font:13px a,",
        "font:initial Arial",
        "font:13px/calc() Arial",
        "font:13px/calc(+) Arial",
        "font:13px/calc(1em+2px) Arial",
        "font:oblique 900deg 13px Arial",
        "font:inherit",
    ] {
        assert!(!shown(&wrapped(style)), "{style}");
        assert!(shown(&styled(style)), "{style}");
    }
}

#[test]
fn a_declaration_ends_where_css_ends_it() {
    for style in [
        "/*;font-size:13px;*/",
        "font-size:1/**/3px",
        "font-family:';font-size:13px;'",
        "x:(;font-size:13px;)",
        "font-size:13px\u{a0}",
        "font-size:13px\u{b}",
        "font-size:13px !x",
        "font-size:13px ()",
        "font-size:x(13px)",
        "font-size:1+3px",
        "font-size:1\\33 px",
        "font-size:13px\\20 ",
        "font-size:13px\\21important",
        "font-size:0e999px",
        "font-size:",
    ] {
        assert!(!shown(&wrapped(style)), "{style}");
        assert!(!shown(&styled(&format!("font-size:0;{style}"))), "{style}");
    }
    for style in [
        "font-size:/* body */13px",
        "font-size/**/: 13px/**/",
        "FONT-SIZE:\n13PX\t",
        "font-family:'/*';font-size:13px",
        "background:url(//cdn.example/*.png);font-size:13px",
        "font-size:13px !important;font-size:0",
        "*zoom:1;font-size:13px",
    ] {
        assert!(shown(&wrapped(style)), "{style}");
    }
    for style in [
        "display:/**/none",
        "font-family:'/*';display:none",
        "display:none;display:blok",
        "display:none;display:block\u{a0}",
        "display:none;display:block block",
        "display:none;display:x()",
        "visibility:hidden;visibility:visible hidden",
        "opacity:0;opacity:x(1)",
        "opacity:1%",
        "opacity:.0000001",
        "font-size:.0000001px",
        "font-size:1e-3px",
        "text-indent:-9999px;text-indent:auto",
        "left:-1e30px",
        "max-width:0;max-width:auto;overflow:hidden",
        "height:0;height:20;overflow:hidden",
        "transform:scale(0)",
        "transform:scale(0);transform:x",
        "clip:rect(0 0 0 0);clip:x",
        "background:#fff;color:#fff;color:#000 x",
        "background:#fff;color:#fff;color:#000\u{a0}",
        "background:#fff;color:#fff;background:#000 x",
        "opacity:0;opacity:0+1",
        "text-indent:-9999px;text-indent:calc(0)",
        "@x{}display:none",
        "@x;display:none",
        "height:0;overflow-y:hidden",
        "transform:scale(0) translate(calc(1px + 1px))",
        "transform:scale(0.01)",
        "transform:scaleX(0)",
        "transform:scale3d(0, 0, 1)",
        "transform:scale(0%) translate(calc(1px + 1px))",
        "transform:scale(0);transform:translateZ(50%)",
        "transform:scale(0);transform:perspective(-10px)",
        "height:-0px;overflow:hidden",
        "max-height:-0px;overflow:hidden",
        "background:#fff;color:#fff;background-image:url(x.png),x",
        "background:#fff;color:#fff;background:url(x.png) url(y.png)",
        "background:#fff;color:#fff;background:#000 url(x.png), url(y.png)",
        "color:transparent;color:light-dark(#000)",
        "color:transparent;color:color-mix(#000, #fff)",
        "color:transparent;color:color(1 2 3)",
        "background:#fff;color:#fff;background:rgba(255, 255, 255, .9)",
        "background:rgba(255, 255, 255, .3);color:#fff",
        "color:hsla(0turn, 0%, 0%, 0)",
        "transform:matrix(0, 0, 0, 0, 0, 0)",
        "height:0;min-height:1px;overflow:hidden",
        "height:0;min-height:100%;overflow:hidden",
        "height:0;overflow:visible hidden",
        "color:window;background:#fff",
        "transform:scale(0);transform:scaleq(1)",
        "transform:scale(0);transform:scale(1px)",
        "transform:scale(0);transform:scale(1,2,3)",
        "transform:scale(0);transform:scale (1)",
        "transform:scale(0);transform:rotate(5)",
        "transform:scale(0);transform:",
        "clip:rect(0 0 0 0);clip:rect(9 9 9 9)",
        "clip:rect(0 0 0 0);clip:rect(1% 1% 1% 1%)",
        "clip-path:inset(100%)",
        "clip-path:inset(0 50%)",
        "clip-path:inset(50%) border-box",
        "clip-path:inset(50%);clip-path:inset(1)",
        "clip-path:inset(50%);clip-path:inset(1px 2px 3px 4px 5px)",
        "background:#fff;color:#fff;color:#0+0+0",
        "background:#fff;color:#fff;color:rgb(0 0,0)",
        "background:#fff;color:#fff;color:rgb(0,,0,0)",
        "background:#fff;color:#fff;color:rgb(1deg,2deg,3deg)",
        "background:#fff;color:#fff;color:rgb(none,0,0)",
        "background:#fff;color:#fff;background:",
        "background:#fff;color:#fff;background:,",
        "background:#fff;color:#fff;background:/",
        "background:#fff;color:#fff;background:#000 #000",
        "background:#fff;color:#fff;background:foogradient(x)",
        "background:#fff;color:#fff;background:linear-gradient()",
        "background:#fff;color:#fff;background:url(1) 5",
        "background:#fff;color:#fff;background-image:none",
        "background:#fff;color:#fff;background-image:x",
        "background:#fff center/cover;color:#fff",
        "background:no-repeat #fff;color:#fff",
        "background-color:#000;background:#fff;color:#fff",
        "background:navy;color:navy",
        "background:#fff;color:#ffff",
        "background:#fff;color:hsl(0, 0%, 100%)",
        "background:#fff;color:rgb(100%, 100%, 100%)",
        "color:rgb(0 0 0 / none)",
    ] {
        assert!(!shown(&styled(style)), "{style}");
    }
    for style in [
        "display:none;display:block",
        "display:none;display:-webkit-box",
        "display:none;display:table-cell",
        "opacity:0;opacity:1",
        "width:0;width:auto;overflow:hidden",
        "height:0;height:1.5em;overflow:hidden",
        "transform:scale(.9)",
        "transform:scale(0.9) rotate(5deg)",
        "color:#fff;background:#fff;background:linear-gradient(90deg, #000 0%, rgb(0, 0, 9) 100%)",
        "color:#fff;background:#fff;color:navy",
        "color:#fff;background:#fff;color:hsl(0, 0%, 0%)",
        "color:#fff;background:#fff;background:#000 url(x.png) no-repeat center / cover",
        "color:#fff;background:#fff;background:#123 url(x.png) center/cover no-repeat",
        "color:#fff;background:#fff;background:#123 left 10px top 0/50% auto no-repeat scroll",
        "color:#fff;background:#fff;background:0 0 #123",
        "color:#fff;background:#fff;background:radial-gradient(circle at top, #000, #123)",
        "color:#fff;background:#fff url('a)b(.png')",
        "color:#fff;background-image:url(x.png);background-color:#fff",
        "transform:rotate(5deg)translate(10px, -50%)",
        "transform:scale(0);transform:none",
        "clip-path:inset(0)",
        "clip-path:inset(50%);clip-path:inset(10% 0)",
        "color:hsl(210, 50%, 40%);background:#fff",
        "color:#000;background:#0001",
        "color:#000;background:#0000000d",
        "color:#000;background:hsla(0, 0%, 0%, .05)",
        "color:#000;background:rgb(0% 0% 0% / 5%)",
        "transform:matrix(1, 0, 0, 1, 10, 0)",
        "height:0;overflow-x:hidden;overflow:visible",
        "height:0;overflow-x:hidden;padding-bottom:20px",
        "width:0;min-width:100%;overflow:hidden",
    ] {
        assert!(shown(&styled(style)), "{style}");
    }
    // What a parent sets is behind, and in, what sets nothing of its own.
    for style in [
        "color:inherit",
        "color:currentcolor",
        "background:none",
        "background:inherit",
        "background-color:transparent",
        "background-image:none",
    ] {
        let inside = styled(style);
        assert!(
            !shown(&format!(
                "<div style=\"color:#fff;background:#fff\">{inside}</div>"
            )),
            "{style}"
        );
        assert!(
            shown(&format!(
                "<div style=\"color:#fff;background:#123\">{inside}</div>"
            )),
            "{style}"
        );
    }
}

#[test]
fn a_colour_is_what_a_person_sees_behind_the_text() {
    let cell = |attributes: &str, style: &str| {
        shown(&format!(
            "<table bgcolor=\"#000000\"><tr><td {attributes} style=\"{style}\">Words</td></tr></table>"
        ))
    };
    // A colour that is seen through is mixed with what is behind it.
    for (background, color, seen) in [
        ("#0008", "#000", true),
        ("#0008", "#777", false),
        ("color-mix(in srgb, rgb(0, 0, 0) 80%, #fff)", "#fff", true),
        ("rgba(0, 0, 0, .05)", "#000", true),
        ("rgba(0, 0, 0, .95)", "#000", false),
        ("rgba(0, 0, 0, .8)", "#000", true),
    ] {
        let html = format!(
            "<div style=\"background:#fff\"><p style=\"background:{background};color:{color}\">Words</p></div>"
        );
        assert_eq!(shown(&html), seen, "{html}");
    }
    assert!(!shown(
        "<div style=\"background:#f4f4f4\">
           <p style=\"background:rgba(255,255,255,.95);color:#ffffff\">Words</p></div>"
    ));
    // A mixed colour is compared as it is seen.
    assert!(!shown(
        "<div style=\"background:#f5f5f5\">
           <p style=\"background:rgba(255,255,255,.5);color:#fafafa\">Words</p></div>"
    ));
    assert!(!shown(
        "<div style=\"background:#f5f5f5\">
           <p style=\"background:rgba(255,255,255,.5);color:#ededed\">Words</p></div>"
    ));
    // An attribute names a colour as a style does, or leaves out its `#`.
    for (behind, over) in [("navy", "0, 0, 128"), ("ffffff", "255, 255, 255")] {
        let cell = |color: &str| {
            shown(&format!(
                "<table><tr><td bgcolor=\"{behind}\">
                   <p style=\"background:rgba({over}, .6);color:{color}\">Words</p></td></tr></table>"
            ))
        };
        assert!(!cell(&format!("rgb({over})")), "{behind}");
        assert!(cell("#808080"), "{behind}");
    }
    // Only the elements a browser reads those attributes on have them.
    for (inside, seen) in [
        ("<font color=\"ffffff\">Words</font>", false),
        (
            "<a href=\"https://shop.example/\" color=\"ffffff\">Words</a>",
            true,
        ),
        ("<p color=\"#ffffff\">Words</p>", true),
        (
            "<p bgcolor=\"#000000\" style=\"color:#000000\">Words</p>",
            true,
        ),
        (
            "<p bgcolor=\"#000000\" style=\"color:#ffffff\">Words</p>",
            false,
        ),
    ] {
        let html = format!("<table bgcolor=\"#ffffff\"><tr><td>{inside}</td></tr></table>");
        assert_eq!(shown(&html), seen, "{html}");
    }
    // A page is white; an image can be any colour.
    let faint = |color: &str| format!("<p style=\"background:#fff3;color:{color}\">Words</p>");
    assert!(!shown(&faint("#fff")));
    assert!(shown(&faint("#000")));
    for image in ["linear-gradient(#000, #333)", "url(night.png)"] {
        let html = format!("<div style=\"background:{image}\">{}</div>", faint("#fff"));
        assert!(shown(&html), "{html}");
    }
    assert!(shown("<p style=\"background:#0009;color:#000\">Words</p>"));
    let over_image = |style: &str| {
        shown(&format!(
            "<div style=\"background:url(day.png)\"><p style=\"{style}\">Words</p></div>"
        ))
    };
    assert!(over_image("background:rgba(0,0,0,.6);color:#000"));
    assert!(!over_image("background:rgba(0,0,0,.9);color:#000"));
    // The style takes the cell's own colour away.
    for style in ["background:none", "background:inherit", "background:0 0"] {
        assert!(cell(
            "bgcolor=\"#ffffff\"",
            &format!("{style};color:#ffffff")
        ));
        assert!(!cell(
            "bgcolor=\"#ffffff\"",
            &format!("{style};color:#000000")
        ));
    }
    // What the reader's system or browser sets is not what is around it.
    for style in [
        "background:#fff;color:#fff;color:windowtext",
        "background:window;color:#000",
        "background:buttonface;color:#000",
        "background:#fff;color:#fff;color:light-dark(#000, #fff)",
        "background:#fff;color:#fff;color:color-mix(in srgb, #000 90%, #fff)",
        "background:#fff;color:#fff;color:color(srgb 0 0 0 / 50%)",
        "background:#fff;color:#fff;color:color(rec2020 0 0 0)",
        "background:#fff;color:#fff;color:color-mix(in srgb, 20% #fff, #000)",
        "background-image:-webkit-image-set(url(x.png) 1x);color:#000",
        "background:-webkit-gradient(linear, left top, left bottom, from(#fff), to(#eee));color:#000",
    ] {
        assert!(cell("", &format!("color:#000;{style}")), "{style}");
    }
}

#[test]
fn a_box_sized_by_its_font_is_as_large_as_its_font() {
    let boxed = |outer: &str| {
        shown(&format!(
            "<div style=\"{outer}\"><p style=\"font-size:16px\">Words</p></div>"
        ))
    };
    assert!(!boxed("font-size:0;height:1em;overflow:hidden"));
    assert!(!boxed("font-size:0;max-width:40em;overflow:hidden"));
    assert!(boxed("font-size:12px;height:1em;overflow:hidden"));
    assert!(boxed("font-size:0;height:20px;overflow:hidden"));
    assert!(boxed("font-size:0;height:2rem;overflow:hidden"));
    assert!(boxed("font-size:0;height:1em"));
    assert!(boxed(
        "font-size:0;height:1em;min-height:44px;overflow:hidden"
    ));
    assert!(boxed(
        "font-size:0;height:1em;overflow:hidden;display:contents"
    ));
    assert!(!boxed(
        "font-size:0;height:1em;overflow:hidden;min-height:1em"
    ));
    assert!(boxed(
        "font-size:0;height:1em;min-height:1rem;overflow:hidden"
    ));
    assert!(boxed(
        "font-size:0;height:1em;padding:0 0 32px;overflow:hidden"
    ));
    assert!(shown(
        "<span style=\"height:0;overflow-x:hidden\">Words</span>"
    ));
    assert!(shown(
        "<table style=\"height:0;overflow-x:hidden\"><tr><td>Words</td></tr></table>"
    ));
    // The page cuts nothing off.
    assert!(shown(
        "<body style=\"font-size:0;height:1em;overflow:hidden\">
           <p style=\"font-size:16px\">Words</p></body>"
    ));
    assert!(!shown(
        "<center style=\"font-size:0;height:1em;overflow:hidden\">
           <p style=\"font-size:16px\">Words</p></center>"
    ));
    assert!(!shown(
        "<b style=\"position:absolute;position:x;font-size:0;height:1em;overflow:hidden\">
           <b style=\"font-size:16px\">Words</b></b>"
    ));
    // Neither a height nor a width applies to a line's text.
    assert!(shown(
        "<a style=\"font-size:0;height:1em;overflow:hidden\">
           <span style=\"font-size:16px\">Words</span></a>"
    ));
    assert!(!shown(
        "<a style=\"display:inline-block;font-size:0;height:1em;overflow:hidden\">
           <span style=\"font-size:16px\">Words</span></a>"
    ));
    // A table's cell grows to hold what is in it.
    assert!(shown(
        "<table><tr><td style=\"font-size:0;height:1em;overflow:hidden\">
           <p style=\"font-size:16px\">Words</p></td></tr></table>"
    ));
    assert!(!shown(
        "<table><tr><td style=\"display:block;font-size:0;height:1em;overflow:hidden\">
           <p style=\"font-size:16px\">Words</p></td></tr></table>"
    ));
    assert!(!shown(
        "<html style=\"font-size:0\"><body><div style=\"height:2rem;overflow:hidden\">
           <p style=\"font-size:16px\">Words</p></div></body></html>"
    ));
}

#[test]
fn a_link_that_holds_only_an_image_is_recorded() {
    let links = |inside: &str| {
        read(&format!(
            "<table><tr><td style=\"font-size:0px\">
               <a href=\"https://shop.example/\">{inside}</a></td></tr></table>"
        ))
        .links
    };
    assert_eq!(links("<img src=\"x\">").len(), 1);
    // Its alternative text is what the link shows.
    let named = links("<img src=\"x\" alt=\"www.shop.example\">");
    assert_eq!(named[0].text_host, "shop.example");
    assert!(!named[0].mismatched);
    assert!(links("<img src=\"x\" alt=\"other.example\">")[0].mismatched);
    // Text that is seen comes before it.
    let both = links("<img src=\"x\" alt=\"other.example\"><b style=\"font-size:13px\">Shop</b>");
    assert_eq!(both[0].text_host, "");
    // As it is when the link sets a size of its own.
    let sized = read(
        "<table><tr><td style=\"font-size:0\"><a style=\"font-size:14px\" href=\"https://shop.example\">
           <img alt=\"other.example\"></a></td></tr></table>",
    )
    .links;
    assert!(sized[0].mismatched);
    // Characters no one sees are no text of the link's.
    assert!(
        links("<img alt=\"other.example\"><b style=\"font-size:13px\">&#8203;</b>")[0].mismatched
    );
    // Where text can be read, a picture's text is not taken for the link's.
    let logo = read("<a href=\"https://shop.example/\"><img alt=\"other.example\"></a>").links;
    assert!(!logo[0].mismatched);
    // Two images are two words.
    let two = links("<img alt=\"www.shop.example\"><img alt=\"www.shop.example\">");
    assert_eq!(two[0].text_host, "");
    assert!(links("<img src=\"x\" style=\"display:none\">").is_empty());
    assert!(links("").is_empty());
}

#[test]
fn a_font_element_sets_a_size_that_can_be_read() {
    assert!(shown(
        "<div style=\"font:0 Arial\"><font size=\"3\">Words</font></div>"
    ));
    assert!(!shown(
        "<div style=\"font:0 Arial\"><font face=\"Arial\">Words</font></div>"
    ));
    assert!(!shown(
        "<font size=\"3\" style=\"font-size:0\">Words</font>"
    ));
    for (size, seen) in [
        ("+1", true),
        (" 3", true),
        ("++3", false),
        ("\u{a0}3", false),
    ] {
        let font = format!("<div style=\"font-size:0\"><font size=\"{size}\">Words</font></div>");
        assert_eq!(shown(&font), seen, "{size}");
    }
}

#[test]
fn a_comment_in_a_style_sheet_parts_no_selector() {
    let sheet = |css: &str| shown(&format!("<style>{css}</style><p class=\"x\">Words</p>"));
    assert!(!sheet("p/* */.x{display:/* */none}"));
    assert!(!sheet("}y{}.x{font-size:0;font-size:1/**/3px}"));
    assert!(!sheet(
        ".y{color:red}p/* */.x{font-size:0;font-size:1/**/3px}"
    ));
}
