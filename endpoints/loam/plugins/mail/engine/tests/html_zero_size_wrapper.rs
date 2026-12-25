//! Text inside a wrapper with `font-size:0` that sets its own readable size is visible.

use loam_mail::html::read;

#[test]
fn text_with_no_size_of_its_own_stays_hidden() {
    let reading = read(r#"<div style="font-size:0px">Unreadable</div>"#);
    assert!(reading.hidden.contains("Unreadable"));
    assert!(!reading.visible.contains("Unreadable"));
}

#[test]
fn text_that_sets_a_readable_size_is_visible() {
    // The markup MJML writes for one paragraph and one link.
    let reading = read(
        r#"<table><tr><td align="left" style="font-size:0px;padding:10px 25px;">
             <div style="font-family:Arial;font-size:13px;line-height:1;">Your order has shipped.
               <a href="https://shop.example/track">Track it</a></div>
           </td></tr></table>"#,
    );
    assert!(
        reading.visible.contains("Your order has shipped."),
        "readable text was filed as hidden: {reading:?}"
    );
    assert_eq!(reading.links.len(), 1);
}

/// Whether text with this size is visible inside a zero-size wrapper.
fn shown_inside(size: &str) -> bool {
    let reading = read(&format!(
        r#"<div style="font-size:0"><p style="font-size:{size}">Words</p></div>"#
    ));
    reading.visible.contains("Words")
}

#[test]
fn a_size_inside_the_wrapper_is_read_as_a_browser_reads_it() {
    for shown in ["13px", "10pt", "1rem", "medium"] {
        assert!(shown_inside(shown), "{shown}");
    }
    // A relative size is relative to the wrapper's zero.
    for hidden in ["1em", "100%", "larger", "inherit", "1px"] {
        assert!(!shown_inside(hidden), "{hidden}");
    }
    let root = read(
        r#"<html style="font-size:0"><body><p style="font-size:1rem">Words</p></body></html>"#,
    );
    assert!(root.hidden.contains("Words"), "{root:?}");
}

#[test]
fn a_size_a_browser_drops_does_not_replace_the_wrappers() {
    for hidden in ["13", "13 px", "13px x", "13.px"] {
        assert!(!shown_inside(hidden), "{hidden}");
    }
}

#[test]
fn a_readable_size_does_not_undo_what_else_hides_text() {
    let reading =
        read(r#"<div style="font-size:0;display:none"><p style="font-size:13px">Words</p></div>"#);
    assert!(reading.hidden.contains("Words"), "{reading:?}");
    assert!(!reading.visible.contains("Words"), "{reading:?}");
}

#[test]
fn a_zero_size_link_counts_only_when_its_text_is_readable() {
    let links = |inner: &str| {
        read(&format!(
            r#"<a href="https://shop.example/track" style="font-size:0">{inner}</a>"#
        ))
        .links
        .len()
    };
    assert_eq!(links(r#"<span style="font-size:13px">Track it</span>"#), 1);
    assert_eq!(links("Track it"), 0);
}
