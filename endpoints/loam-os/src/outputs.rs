//! Copying a run's outputs out of a machine: what may come back, and how the host checks it. An
//! output comes back only as a regular file with no link on its path (the proposal's [A run]):
//! `stat` of every part of the path, none followed, then the file alone as a tar stream whose one
//! entry must be a regular file of the size `stat` saw. [`crate::runtime::CliRuntime`] runs the
//! two commands; this module judges what they said.
//!
//! [A run]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-run

use std::io::Read;
use std::path::Path;

use crate::runtime::RuntimeError;

/// Why an output was not copied out of a machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Omission {
    /// Nothing is at its path.
    Missing,
    /// It, or a directory on its path, is a symbolic link.
    Link,
    /// It is a directory, a device, a socket or a pipe: not a regular file.
    NotAFile,
    /// It is larger than the host copies.
    TooLarge,
}

impl Omission {
    /// As a run's result names it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Link => "link",
            Self::NotAFile => "not-a-file",
            Self::TooLarge => "too-large",
        }
    }
}

/// What came of copying an output out of a machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Copied {
    /// A regular file, with no link on its path, copied whole.
    File {
        /// Its size.
        bytes: u64,
        /// Its SHA-256, lowercase hex.
        sha256: String,
    },
    /// Not copied, and why; its size when the host saw one.
    Omitted {
        /// Why.
        reason: Omission,
        /// Its size, when it has one.
        bytes: Option<u64>,
    },
}

/// Each path from `root` down to `root/path`: `a/b/c` under `/w` is `/w/a`, `/w/a/b`, `/w/a/b/c`.
pub(crate) fn path_prefixes(root: &str, path: &str) -> Vec<String> {
    let mut at = root.trim_end_matches('/').to_owned();
    path.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(|part| {
            at.push('/');
            at.push_str(part);
            at.clone()
        })
        .collect()
}

/// What `stat --format=%F|%s` said of each of `count` parts: the file's size when every part but
/// the last is a directory and the last a regular file; otherwise why not, with the last part's
/// size when it was seen.
pub(crate) fn judge_path(out: &str, count: usize) -> Result<u64, (Omission, Option<u64>)> {
    let lines: Vec<(&str, Option<u64>)> = out
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let (kind, size) = line.rsplit_once('|').unwrap_or((line, ""));
            (kind.trim(), size.trim().parse().ok())
        })
        .collect();
    for (index, (kind, size)) in lines.iter().enumerate() {
        let last = index + 1 == count;
        if *kind == "symbolic link" {
            return Err((Omission::Link, if last { *size } else { None }));
        }
        if !last && *kind != "directory" {
            return Err((Omission::Missing, None));
        }
        if last {
            return if kind.starts_with("regular") {
                size.ok_or((Omission::NotAFile, None))
            } else {
                Err((Omission::NotAFile, *size))
            };
        }
    }
    Err((Omission::Missing, None))
}

/// Read a tar stream holding one regular file of `size` bytes into `target`, hashing it. Extended
/// headers (`x`, `g`) before it are skipped; any other entry is refused.
pub(crate) fn untar_one(
    mut stream: impl Read,
    target: &Path,
    size: u64,
) -> Result<Copied, RuntimeError> {
    use sha2::Digest;
    let bad = |what: &str| RuntimeError::new(format!("the copy is not one regular file: {what}"));
    let unwritable = |error: std::io::Error| {
        RuntimeError::new(format!("cannot write {}: {error}", target.display()))
    };
    let mut header = [0_u8; 512];
    loop {
        stream
            .read_exact(&mut header)
            .map_err(|error| bad(&error.to_string()))?;
        let length = tar_number(&header[124..136]).ok_or_else(|| bad("its size cannot be read"))?;
        match header[156] {
            b'x' | b'g' => {
                let padded = length.div_ceil(512) * 512;
                std::io::copy(&mut (&mut stream).take(padded), &mut std::io::sink())
                    .map_err(|error| bad(&error.to_string()))?;
            }
            b'0' | 0 => {
                if length != size {
                    return Err(bad(&format!(
                        "it holds {length} bytes, not the {size} stat saw"
                    )));
                }
                break;
            }
            other => return Err(bad(&format!("an entry of type `{}`", char::from(other)))),
        }
    }
    let file = std::fs::File::create(target).map_err(unwritable)?;
    let mut writer = std::io::BufWriter::new(file);
    let mut hasher = sha2::Sha256::new();
    let mut left = size;
    let mut buffer = vec![0_u8; 64 * 1024];
    while left > 0 {
        let want = usize::try_from(left).map_or(buffer.len(), |left| left.min(buffer.len()));
        let read = stream
            .read(&mut buffer[..want])
            .map_err(|error| bad(&error.to_string()))?;
        if read == 0 {
            return Err(bad("it ended early"));
        }
        hasher.update(&buffer[..read]);
        std::io::Write::write_all(&mut writer, &buffer[..read]).map_err(unwritable)?;
        left -= read as u64;
    }
    std::io::Write::flush(&mut writer).map_err(unwritable)?;
    // The rest of the stream (padding and the end blocks) is the runtime's to finish writing.
    let _ = std::io::copy(&mut stream, &mut std::io::sink());
    Ok(Copied::File {
        bytes: size,
        sha256: hex(&hasher.finalize()),
    })
}

/// The one regular file of a small tar stream held in memory, as `cp <container>:<file> -`
/// answers it: extended headers (`x`, `g`) before it are skipped, and anything else is `None`.
pub(crate) fn untar_small(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut at = 0;
    loop {
        let header = bytes.get(at..at + 512)?;
        let length = usize::try_from(tar_number(&header[124..136])?).ok()?;
        at += 512;
        match header[156] {
            b'x' | b'g' => at += length.div_ceil(512) * 512,
            b'0' | 0 if header.iter().any(|b| *b != 0) => {
                return bytes.get(at..at + length).map(<[u8]>::to_vec);
            }
            _ => return None,
        }
    }
}

/// A tar header's numeric field: octal, or base-256 when its first byte has the high bit set.
fn tar_number(field: &[u8]) -> Option<u64> {
    if let Some((first, rest)) = field.split_first()
        && first & 0x80 != 0
    {
        return rest.iter().try_fold(u64::from(first & 0x7f), |acc, b| {
            acc.checked_mul(256)?.checked_add(u64::from(*b))
        });
    }
    let text: String = field
        .iter()
        .take_while(|b| **b != 0)
        .map(|b| char::from(*b))
        .collect();
    let text = text.trim();
    if text.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(text, 8).ok()
}

/// Lowercase hex.
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tar header for one entry of `kind` holding `size` bytes, as `cp ... -` writes it.
    fn header(name: &str, kind: u8, size: u64) -> Vec<u8> {
        let mut header = vec![0_u8; 512];
        header[..name.len()].copy_from_slice(name.as_bytes());
        let size = format!("{size:011o}\0");
        header[124..136].copy_from_slice(size.as_bytes());
        header[156] = kind;
        header
    }

    #[test]
    fn an_output_is_copied_only_as_a_regular_file_with_no_link_on_its_path() {
        assert_eq!(
            path_prefixes("/loam/work", ".git/afd-verify-record.json"),
            ["/loam/work/.git", "/loam/work/.git/afd-verify-record.json"]
        );
        let judge = |lines: &[&str], count| judge_path(&format!("{}\n", lines.join("\n")), count);
        assert_eq!(judge(&["directory|4096", "regular file|412"], 2), Ok(412));
        assert_eq!(judge(&["regular empty file|0"], 1), Ok(0));
        // A link anywhere on the path, a directory, a missing part, or a file where a
        // directory should be.
        assert_eq!(
            judge(&["symbolic link|11", "regular file|412"], 2),
            Err((Omission::Link, None))
        );
        assert_eq!(
            judge(&["directory|4096", "symbolic link|11"], 2),
            Err((Omission::Link, Some(11)))
        );
        assert_eq!(
            judge(&["directory|4096", "directory|4096"], 2),
            Err((Omission::NotAFile, Some(4096)))
        );
        assert_eq!(
            judge(&["directory|4096"], 2),
            Err((Omission::Missing, None))
        );
        assert_eq!(
            judge(&["regular file|3", "regular file|3"], 2),
            Err((Omission::Missing, None))
        );
        assert_eq!(judge(&["fifo|0"], 1), Err((Omission::NotAFile, Some(0))));
    }

    #[test]
    fn a_copy_is_read_as_one_regular_file_and_hashed() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("out");
        let mut tar = header("pax", b'x', 20);
        tar.extend(vec![b'p'; 20]);
        tar.extend(vec![0; 512 - 20]);
        tar.extend(header("record.json", b'0', 3));
        tar.extend(b"abc");
        tar.extend(vec![0; 512 - 3 + 1024]);
        assert_eq!(
            untar_one(tar.as_slice(), &target, 3).unwrap(),
            Copied::File {
                bytes: 3,
                sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
                    .to_owned(),
            }
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"abc");
        // A link, a size other than stat's, or a short stream is refused.
        let link = header("record.json", b'2', 0);
        assert!(untar_one(link.as_slice(), &target, 0).is_err());
        let mut other = header("record.json", b'0', 4);
        other.extend(b"abcd");
        assert!(untar_one(other.as_slice(), &target, 3).is_err());
        let mut short = header("record.json", b'0', 3);
        short.extend(b"ab");
        assert!(untar_one(short.as_slice(), &target, 3).is_err());
        assert_eq!(tar_number(&[0x80, 0, 0, 0, 0, 0, 0, 1, 0]), Some(256));
    }
}
