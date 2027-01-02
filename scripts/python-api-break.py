#!/usr/bin/env python3
"""Hold a Python `afd` API break to a `### Breaking changes` entry (#4147).

Runs `griffe check` on the `afd` package against the newest `python-v*` tag, and
when griffe reports a breaking change, requires a pending `afd-python` fragment in
`.changeset/` with a non-empty `### Breaking changes` section. With none, it fails
naming each changed object.

A version staged by the version PR but not tagged yet (the manifest's version
crosses a breaking boundary above the tag's) has consumed its fragments into
`python/CHANGELOG.md`, so a non-empty `### Breaking changes` section under that
version's heading counts too.

The fragment must bump `minor` or `major` before 1.0, and `major` from 1.0: a
breaking change is never a patch. Fenced code is not read, as the release tooling
does not read it.

A change to a private name, an object or parameter whose name starts with one
underscore (`Context.__init__(_signal)`), is not a break, except a parameter added
as required: griffe reports a private
dataclass field as moved whenever a public one is added before it.

It fails closed: no `python-v*` tag (a shallow checkout fetches none; fetch them
first), or a griffe run that fails without reporting a breakage, is an error,
never a pass.

Usage, from the repository root, with the griffe command after `--`:

    python scripts/python-api-break.py -- uv run --project python --frozen --only-group api-break griffe
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import subprocess
import sys
import tomllib

TAG_PREFIX = "python-v"
TAG = re.compile(r"^python-v(\d+)\.(\d+)\.(\d+)$")
SEMVER_CORE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
FRONTMATTER = re.compile(r"\A---\r?\n(.*?)\r?\n?---(?:\r?\n|\Z)", re.DOTALL)
PYTHON_LINE = re.compile(r'^["\']?afd-python["\']?\s*:\s*(patch|minor|major)\s*$')
# griffe's oneline format: `<file>:<line>: <object>: <change>`
BREAKAGE = re.compile(r"^(?P<file>.+?):(?P<line>\d+): (?P<object>.+?): (?P<change>.+)$")
# As scripts/release/tracks.mjs parseEntries reads a fragment's headings.
BREAKING_HEADING = re.compile(r"^###\s+breaking changes\s*$", re.IGNORECASE)


class CheckError(Exception):
    """A reason the check could not run; it exits 2."""


def latest_tag(tags: list[str]) -> str:
    """The highest `python-vX.Y.Z` tag by version, not by name (0.14 is above 0.9)."""
    versions = []
    for tag in tags:
        match = TAG.match(tag.strip())
        if match:
            versions.append((tuple(int(part) for part in match.groups()), tag.strip()))
    if not versions:
        raise CheckError(
            "no python-v* tag to compare against. A shallow checkout has none: fetch them with "
            "git fetch --no-tags --depth=1 origin '+refs/tags/python-v*:refs/tags/python-v*'"
        )
    return max(versions)[1]


def git_tags(root: str) -> list[str]:
    result = subprocess.run(
        ["git", "tag", "--list", f"{TAG_PREFIX}*"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise CheckError(f"git tag failed: {result.stderr.strip()}")
    return result.stdout.splitlines()


def is_private(name: str) -> bool:
    """`_name` is private; `__init__` and other dunders are not."""
    return name.startswith("_") and not (name.startswith("__") and name.endswith("__"))


def private_change(path: str, change: str) -> bool:
    """Whether griffe's object path (`Cls.__init__(_param)`) names a private part. A private
    parameter added as required still breaks every call, so that change always counts."""
    match = re.fullmatch(r"(?P<path>[^(]+)(?:\((?P<param>[^)]*)\))?", path)
    if not match:
        return False
    if any(is_private(part) for part in match.group("path").split(".")):
        return True
    param = match.group("param")
    return bool(param) and is_private(param) and not change.startswith("Parameter was added")


def parse_breakages(output: str) -> list[dict[str, str]]:
    found = []
    for raw in output.splitlines():
        match = BREAKAGE.match(raw.strip())
        if match:
            found.append(match.groupdict())
    return found


def prose_lines(text: str) -> list[str]:
    """The lines outside fenced code, as tracks.mjs `fences()` reads them: a fence closes only
    on its own character, at least as long."""
    lines, fence = [], None
    for line in text.splitlines():
        marker = re.match(r"^\s*(`{3,}|~{3,})", line)
        if fence:
            if marker and marker.group(1)[0] == fence[0] and len(marker.group(1)) >= len(fence):
                fence = None
            continue
        if marker:
            fence = marker.group(1)
            continue
        lines.append(line)
    return lines


def section(text: str, heading: re.Pattern[str], stop: str) -> str | None:
    """The prose under the first `heading` line, up to the next line matching `stop`."""
    lines = prose_lines(text)
    for index, line in enumerate(lines):
        # No leading space, as tracks.mjs parseEntries reads a heading.
        if heading.match(line.rstrip()):
            body = []
            for rest in lines[index + 1 :]:
                if re.match(stop, rest):
                    break
                body.append(rest)
            return "\n".join(body)
    return None


def has_breaking_entry(markdown: str, stop: str = r"^#{1,3}\s") -> bool:
    body = section(markdown, BREAKING_HEADING, stop)
    return body is not None and body.strip() != ""


def fragments_with_breaking_entry(
    root: str, changeset_dir: str, bumps: tuple[str, ...] = ("minor", "major")
) -> tuple[list[str], list[str]]:
    """The pending afd-python fragments, and those of them with a Breaking changes entry and
    one of `bumps`: a breaking change is never a patch."""
    pending, breaking = [], []
    for path in sorted(glob.glob(os.path.join(changeset_dir, "*.md"))):
        if os.path.basename(path).lower() == "readme.md":
            continue
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        match = FRONTMATTER.match(text)
        if not match:
            continue
        lines = [PYTHON_LINE.match(line.strip()) for line in match.group(1).splitlines()]
        bump = next((line.group(1) for line in lines if line), None)
        if bump is None:
            continue
        name = os.path.relpath(path, root).replace(os.sep, "/")
        pending.append(name)
        if bump in bumps and has_breaking_entry(text[match.end() :]):
            breaking.append(name)
    return pending, breaking


def staged_release_entry(changelog: str, version: str) -> bool:
    """A non-empty Breaking changes section under `## [version]` (dated or not) in the changelog."""
    heading = re.compile(rf"^## \[{re.escape(version)}\](\s|$)")
    lines = prose_lines(changelog)
    for index, line in enumerate(lines):
        if heading.match(line):
            body = []
            for after in lines[index + 1 :]:
                if after.startswith("## "):
                    break
                body.append(after)
            return has_breaking_entry("\n".join(body))
    return False


def version_of(text: str) -> tuple[int, int, int]:
    match = SEMVER_CORE.match(text.strip())
    if not match:
        raise CheckError(f"expected an X.Y.Z version, got {text!r}")
    return tuple(int(part) for part in match.groups())  # type: ignore[return-value]


def is_breaking_bump(
    tag_version: tuple[int, int, int], manifest_version: tuple[int, int, int]
) -> bool:
    """Whether `manifest_version` crosses a breaking semver boundary from `tag_version`:
    minor or major before 1.0, major from 1.0."""
    if tag_version[0] == 0:
        return manifest_version[:2] > tag_version[:2]
    return manifest_version[0] > tag_version[0]


def run(args: argparse.Namespace) -> int:
    if not args.griffe:
        raise CheckError(
            "give the griffe command after --, such as: "
            "-- uv run --project python --frozen --only-group api-break griffe"
        )
    tag = args.against or latest_tag(git_tags(args.root))
    command = [
        *args.griffe,
        "check",
        args.package,
        "--search",
        args.search,
        "--against",
        tag,
        "--format",
        "oneline",
        "--no-color",
        # Read source only: never import an installed afd where the source is missing.
        "--no-inspection",
    ]
    print(f"$ {' '.join(command)}", flush=True)
    result = subprocess.run(command, cwd=args.root, capture_output=True, text=True, check=False)
    # griffe prints the breakages to stderr, among its log lines.
    output = f"{result.stdout}\n{result.stderr}"
    breakages = parse_breakages(output)
    if result.returncode != 0 and not breakages:
        raise CheckError(
            f"griffe exited {result.returncode} without reporting a breakage:\n{output.strip()}"
        )
    if result.returncode == 0 and breakages:
        raise CheckError(f"griffe exited 0 but printed breakage lines:\n{output.strip()}")
    private = [item for item in breakages if private_change(item["object"], item["change"])]
    breakages = [item for item in breakages if item not in private]
    if private:
        print(f"Not counted, private: {', '.join(item['object'] for item in private)}")
    if not breakages:
        print(f"No breaking change to the {args.package} API since {tag}.")
        return 0

    with open(os.path.join(args.root, args.manifest), "rb") as handle:
        manifest_version = tomllib.load(handle)["project"]["version"]
    man_ver = version_of(manifest_version)
    tag_ver = version_of(tag[len(TAG_PREFIX) :]) if TAG.match(tag) else None
    staged_above_tag = tag_ver is not None and man_ver > tag_ver
    staged_changelog_breaking = False
    if staged_above_tag:
        with open(os.path.join(args.root, args.changelog), encoding="utf-8") as handle:
            staged_changelog_breaking = staged_release_entry(handle.read(), manifest_version)

    # Before 1.0 a breaking change is a minor; from 1.0 it is a major.
    bumps = ("minor", "major") if man_ver[0] == 0 else ("major",)
    changeset_dir = os.path.join(args.root, args.changesets)
    pending, breaking = fragments_with_breaking_entry(args.root, changeset_dir, bumps)
    print(f"griffe reports {len(breakages)} breaking change(s) since {tag}:")
    for item in breakages:
        print(f"  {item['object']}: {item['change']} ({item['file']}:{item['line']})")

    # A staged version above the tag whose changelog already records Breaking changes must itself
    # cross a breaking semver boundary; an unrelated pending fragment cannot excuse it.
    if staged_changelog_breaking and tag_ver is not None and not is_breaking_bump(tag_ver, man_ver):
        print(
            f"::error::Staged version {manifest_version} in {args.changelog} records "
            f"### Breaking changes, but {tag} -> {manifest_version} is not a breaking semver bump."
        )
        return 1

    if breaking:
        print(f"Recorded under ### Breaking changes in: {', '.join(breaking)}")
        return 0

    # Only a release tag has a version to compare; another --against ref skips this.
    if staged_changelog_breaking:
        print(f"Recorded under ### Breaking changes for {manifest_version} in {args.changelog}")
        return 0

    names = sorted({f"{item['object']} ({item['file']})" for item in breakages})
    print(
        f"::error::The afd API changed incompatibly since {tag} and no pending afd-python "
        f"fragment bumping {' or '.join(bumps)} has a ### Breaking changes entry. "
        f"Changed: {', '.join(names)}"
    )
    where = ", ".join(pending) if pending else "a new .changeset/<name>-python.md fragment"
    print(
        "Describe each change and what a caller does about it under ### Breaking changes in "
        f"{where}, bumped {' or '.join(bumps)}, or restore the API."
    )
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", default=".")
    parser.add_argument("--package", default="afd")
    parser.add_argument("--search", default="python/src")
    parser.add_argument("--changesets", default=".changeset")
    parser.add_argument("--manifest", default="python/pyproject.toml")
    parser.add_argument("--changelog", default="python/CHANGELOG.md")
    parser.add_argument("--against", default=None, help="a ref to compare with, not the newest tag")
    parser.add_argument("griffe", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.griffe and args.griffe[0] == "--":
        args.griffe = args.griffe[1:]
    try:
        return run(args)
    except CheckError as error:
        print(f"::error::{error}")
        return 2


if __name__ == "__main__":
    sys.exit(main())
