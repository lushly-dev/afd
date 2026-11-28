"""The address and port the gateway's launch daemon binds, read from the host.

The launch daemon tracked in the repository names no address: its ``--address`` and ``--port``
values are placeholders. Each host keeps its own in one file only root can write
(``/Library/FactoryGateway/etc/listen``), holding one line, ``<address> <port>``. ``install.sh``
renders the plist launchd loads from the tracked one and that file. ``reconfigure.sh`` checks
that the installed plist still binds what the file says. Both run this module with the
release's Python, as root, before anything changes::

    python -I -m botcore_factory.gateway.listen render --listen F --template T --out O
    python -I -m botcore_factory.gateway.listen check --listen F --plist P
    python -I -m botcore_factory.gateway.listen url --plist P

The address must pass ``check_bind_address``, the rule ``serve`` applies without
``--allow-any-address``, so a file the daemon would refuse is refused before it stops.
"""

from __future__ import annotations

import ctypes
import errno
import ipaddress
import os
import plistlib
import stat
import sys
from dataclasses import dataclass
from pathlib import Path
from xml.parsers.expat import ExpatError

import click
from botcore.host_http import check_bind_address

ADDRESS_FLAG = "--address"
PORT_FLAG = "--port"
ADDRESS_PLACEHOLDER = "LISTEN_ADDRESS"
PORT_PLACEHOLDER = "LISTEN_PORT"
#: Far more than one line needs; a larger file is not a listen file.
MAX_BYTES = 256
#: The listen file's owner the command line requires: root, since only root may say where the
#: daemon binds. Tests replace it with their own uid.
REQUIRED_OWNER = 0


#: ``ACL_TYPE_EXTENDED`` in macOS's ``<sys/acl.h>``: the only ACL type macOS files carry.
_DARWIN_ACL_TYPE_EXTENDED = 0x00000100
#: By its fixed path, so no ``DYLD_*`` search path can put another library in root's process.
_DARWIN_LIBSYSTEM = "/usr/lib/libSystem.B.dylib"


class ListenError(ValueError):
    """A listen file or plist the installer must refuse; the message says what to fix."""


@dataclass(frozen=True)
class Listen:
    address: str
    port: int


def read_listen(path: Path, owner_uid: int) -> Listen:
    """The file's address and port, refusing one root alone could not have written.

    It must be a regular file (not a link) owned by ``owner_uid`` (``REQUIRED_OWNER`` from the
    command line) that no group or other account can write. It is opened without following a
    link, and the opened file is the one checked, so a swap between the check and the read is
    refused.
    """
    try:
        fd = os.open(
            path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
    except FileNotFoundError:
        raise ListenError(
            f"{path} is missing: create it as root with one line, '<address> <port>'"
        ) from None
    except OSError as exc:
        # O_NOFOLLOW on a link fails with ELOOP (or EMLINK on some systems).
        if os.path.islink(path):
            raise ListenError(f"{path} is a link; it must be a file of its own") from None
        raise ListenError(f"{path} cannot be read: {exc.strerror}") from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ListenError(f"{path} is not a regular file")
        if info.st_uid != owner_uid:
            raise ListenError(f"{path} is owned by uid {info.st_uid}, not {owner_uid}")
        if info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise ListenError(
                f"{path} is writable by group or others (mode {stat.S_IMODE(info.st_mode):o})"
            )
        if has_extended_acl(fd, str(path)):
            raise ListenError(
                f"{path} carries an access control list, which can let another account write "
                f"it whatever its mode: clear it as root (chmod -N {path} on macOS)"
            )
        raw = os.read(fd, MAX_BYTES + 1)
    finally:
        os.close(fd)
    if len(raw) > MAX_BYTES:
        raise ListenError(f"{path} is longer than one line")
    return parse_listen(raw, str(path))


def has_extended_acl(fd: int, name: str = "the file") -> bool:
    """Whether the open file carries an ACL beyond its mode bits.

    Any such ACL is refused rather than read: an entry can grant write to another account while
    the mode says ``0644``. macOS answers through ``acl_get_fd_np``; Linux keeps a POSIX ACL in
    the ``system.posix_acl_access`` attribute, which exists only when the ACL extends the mode.
    Elsewhere there is nothing to check.
    """
    if sys.platform == "darwin":
        libc = ctypes.CDLL(_DARWIN_LIBSYSTEM, use_errno=True)
        libc.acl_get_fd_np.restype = ctypes.c_void_p
        libc.acl_get_fd_np.argtypes = [ctypes.c_int, ctypes.c_int]
        libc.acl_free.argtypes = [ctypes.c_void_p]
        ctypes.set_errno(0)
        acl = libc.acl_get_fd_np(fd, _DARWIN_ACL_TYPE_EXTENDED)
        if acl:
            libc.acl_free(acl)
            return True
        err = ctypes.get_errno()
        if err == errno.ENOENT:
            return False
        raise ListenError(f"{name}'s access control list cannot be read: {os.strerror(err)}")
    if hasattr(os, "getxattr"):
        try:
            os.getxattr(fd, "system.posix_acl_access")
        except OSError as exc:
            if exc.errno in (
                errno.ENODATA,
                errno.ENOTSUP,
                getattr(errno, "ENOATTR", errno.ENODATA),
            ):
                return False
            raise ListenError(
                f"{name}'s access control list cannot be read: {exc.strerror}"
            ) from None
        return True
    return False


def parse_listen(raw: bytes, name: str) -> Listen:
    """One line, ``<address> <port>``, with an address the daemon would bind."""
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        raise ListenError(f"{name} is not plain ASCII") from None
    lines = [line for line in text.splitlines() if line.strip()]
    if len(lines) != 1:
        raise ListenError(f"{name} must hold one line, '<address> <port>'; it holds {len(lines)}")
    fields = lines[0].split()
    if len(fields) != 2:
        raise ListenError(f"{name} must hold '<address> <port>', not {lines[0]!r}")
    address, port_text = fields
    try:
        check_bind_address(address)
    except ValueError as exc:
        raise ListenError(f"{name}: {exc}") from None
    if not port_text.isdigit() or not 1 <= int(port_text) <= 65535:
        raise ListenError(f"{name}: {port_text!r} is not a port (1-65535)")
    return Listen(str(ipaddress.ip_address(address)), int(port_text))


def _arguments(plist: dict[str, object], name: str) -> list[str]:
    args = plist.get("ProgramArguments")
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise ListenError(f"{name} has no ProgramArguments list of strings")
    return args


def _value_index(args: list[str], flag: str, name: str) -> int:
    if args.count(flag) != 1:
        raise ListenError(f"{name} must name {flag} once; it names it {args.count(flag)} times")
    index = args.index(flag) + 1
    if index >= len(args):
        raise ListenError(f"{name} names {flag} with no value")
    return index


def _load(data: bytes, name: str) -> dict[str, object]:
    try:
        plist = plistlib.loads(data)
    except (plistlib.InvalidFileException, ExpatError, ValueError) as exc:
        raise ListenError(f"{name} does not parse: {type(exc).__name__}") from None
    if not isinstance(plist, dict):
        raise ListenError(f"{name} is not a dictionary")
    return plist


def render(template: bytes, listen: Listen, name: str = "the staged launch daemon") -> bytes:
    """The template with its two placeholders replaced by the host's address and port.

    A template that already names an address or port is refused, so no host's values come
    from the repository.
    """
    plist = _load(template, name)
    args = _arguments(plist, name)
    for flag, placeholder, value in (
        (ADDRESS_FLAG, ADDRESS_PLACEHOLDER, listen.address),
        (PORT_FLAG, PORT_PLACEHOLDER, str(listen.port)),
    ):
        index = _value_index(args, flag, name)
        if args[index] != placeholder:
            raise ListenError(
                f"{name} names {flag} {args[index]!r}; the tracked plist carries "
                f"{placeholder!r} and the host's value comes from the listen file"
            )
        args[index] = value
    return plistlib.dumps(plist, fmt=plistlib.FMT_XML, sort_keys=False)


def _bound(plist: bytes, name: str) -> tuple[str, str]:
    args = _arguments(_load(plist, name), name)
    return args[_value_index(args, ADDRESS_FLAG, name)], args[_value_index(args, PORT_FLAG, name)]


def owner_url(plist: bytes, name: str = "the launch daemon") -> str:
    """The owner route's URL on the address and port the plist binds, IPv6 in brackets."""
    address, port = _bound(plist, name)
    try:
        parsed = Listen(str(ipaddress.ip_address(address)), int(port))
    except ValueError:
        raise ListenError(f"{name} binds {address!r} {port!r}, not an address and port") from None
    host = f"[{parsed.address}]" if ":" in parsed.address else parsed.address
    return f"http://{host}:{parsed.port}/owner/call"


def check(installed: bytes, listen: Listen, name: str = "the installed launch daemon") -> None:
    """Refuse an installed plist that binds other than what the listen file says."""
    named = _bound(installed, name)
    want = (listen.address, str(listen.port))
    if named != want:
        raise ListenError(
            f"{name} binds {named[0]} {named[1]}, but the listen file says {want[0]} {want[1]}: "
            "install again (the runbook's Update the code) to bind the listen file's"
        )


@click.group("listen")
def main() -> None:
    """Render or check the launch daemon against the host's listen file."""


_listen_option = click.option(
    "--listen", "listen_file", required=True, type=click.Path(path_type=Path)
)


def _read_bytes(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError as exc:
        raise click.ClickException(f"{path} cannot be read: {exc.strerror}") from None


@main.command("render")
@_listen_option
@click.option("--template", required=True, type=click.Path(path_type=Path))
@click.option("--out", required=True, type=click.Path(path_type=Path))
def render_command(listen_file: Path, template: Path, out: Path) -> None:
    """Write the plist launchd will load: the template with the listen file's values."""
    try:
        data = render(_read_bytes(template), read_listen(listen_file, REQUIRED_OWNER))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None
    out.write_bytes(data)


@main.command("check")
@_listen_option
@click.option("--plist", "plist_file", required=True, type=click.Path(path_type=Path))
def check_command(listen_file: Path, plist_file: Path) -> None:
    """Exit non-zero if the installed plist binds other than the listen file says."""
    try:
        check(_read_bytes(plist_file), read_listen(listen_file, REQUIRED_OWNER))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None


@main.command("url")
@click.option("--plist", "plist_file", required=True, type=click.Path(path_type=Path))
def url_command(plist_file: Path) -> None:
    """Print the owner route's URL on what the plist binds, which confirms the start."""
    try:
        click.echo(owner_url(_read_bytes(plist_file)))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None


if __name__ == "__main__":
    sys.exit(main())
