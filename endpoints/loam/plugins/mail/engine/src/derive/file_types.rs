//! Compare a detected signature with the name and type of a received or attached file.

/// What a file's bytes should show for the ending of its name, or for its
/// declared type when the name has no ending the engine knows: data.
const EXPECTED: &[(&[&str], &[&str], &str)] = &[
    (&["pdf"], &["application/pdf"], "application/pdf"),
    (&["png"], &["image/png"], "image/png"),
    (&["jpg", "jpeg"], &["image/jpeg", "image/jpg"], "image/jpeg"),
    (&["gif"], &["image/gif"], "image/gif"),
    (&["webp"], &["image/webp"], "image/webp"),
    (
        &["heic", "heif"],
        &["image/heic", "image/heif"],
        "image/heic",
    ),
    (
        &["doc", "xls", "ppt", "msg"],
        &[
            "application/msword",
            "application/vnd.ms-excel",
            "application/vnd.ms-powerpoint",
        ],
        "application/x-ole-storage",
    ),
    (
        &[
            "docx", "xlsx", "pptx", "zip", "odt", "ods", "odp", "epub", "jar",
        ],
        &["application/zip", "application/vnd.openxmlformats"],
        "application/zip",
    ),
    (
        &["rar"],
        &["application/vnd.rar", "application/x-rar"],
        "application/vnd.rar",
    ),
    (
        &["7z"],
        &["application/x-7z-compressed"],
        "application/x-7z-compressed",
    ),
    (
        &["gz", "tgz"],
        &["application/gzip", "application/x-gzip"],
        "application/gzip",
    ),
    (&["ics"], &["text/calendar"], "text/calendar"),
    (&["mp4", "m4v"], &["video/mp4"], "video/mp4"),
    (&["mov"], &["video/quicktime"], "video/quicktime"),
];

/// The ending a file gets when the engine names it by what its bytes show:
/// only for a kind that one ending names, never for a container that holds
/// several kinds or for a program.
#[must_use]
pub fn ending(detected: &str) -> Option<&'static str> {
    EXPECTED
        .iter()
        .find(|(_, _, kind)| *kind == detected)
        .map(|(endings, _, _)| endings[0])
        .filter(|ending| !matches!(*ending, "doc" | "docx"))
}

/// The kinds of file that run as programs.
const PROGRAMS: &[&str] = &[
    "application/x-msdownload",
    "application/x-executable",
    "application/x-mach-binary",
];

/// The name endings and types that say a file is a program.
const PROGRAM_ENDINGS: &[&str] = &[
    "exe", "dll", "msi", "scr", "com", "bin", "so", "dylib", "app",
];

fn declared_family(declared: &str) -> Option<&'static str> {
    EXPECTED
        .iter()
        .find(|(_, types, _)| types.iter().any(|kind| declared.starts_with(kind)))
        .map(|(_, _, expected)| *expected)
}

/// Whether what the bytes are differs from what the part says it is: a
/// program that says it is anything but a program, or a file whose bytes are
/// another kind than its name's ending, or failing that its type, says.
pub(super) fn differs(detected: &str, declared: &str, name: &str) -> bool {
    let name = name.to_lowercase();
    let ending = name
        .rsplit_once('.')
        .map(|(_, ending)| ending.trim())
        .unwrap_or_default();
    if PROGRAMS.contains(&detected) {
        return !PROGRAM_ENDINGS.contains(&ending)
            && !(ending.is_empty()
                && (PROGRAMS.contains(&declared)
                    || declared == "application/x-dosexec"
                    || declared == "application/octet-stream"));
    }
    let by_ending = EXPECTED
        .iter()
        .find(|(endings, _, _)| endings.contains(&ending))
        .map(|(_, _, expected)| *expected);
    let expected = by_ending.or_else(|| declared_family(declared));
    // An office document is a zip; an older one is an OLE file.
    expected.is_some_and(|expected| expected != detected)
}

/// On upload the picker supplies a separate claim about the file's type.
/// Compare it even when the name has a familiar extension. An unspecified
/// type makes no claim, and a container signature cannot tell its formats apart.
pub(crate) fn upload_differs(detected: &str, declared: &str, name: &str) -> bool {
    let declared = declared
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if differs(detected, &declared, name) {
        return true;
    }
    let kind = declared.as_str();
    match kind {
        "" | "application/octet-stream" => false,
        "application/epub+zip" | "application/java-archive" => detected != "application/zip",
        "application/vnd.ms-outlook" => detected != "application/x-ole-storage",
        _ if kind.starts_with("application/vnd.oasis.opendocument.") => {
            detected != "application/zip"
        }
        _ if PROGRAMS.contains(&detected) => differs(detected, kind, ""),
        _ => declared_family(kind).unwrap_or(kind) != detected,
    }
}
