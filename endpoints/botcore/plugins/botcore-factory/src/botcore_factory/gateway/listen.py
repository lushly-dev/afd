"""The address and port the gateway's service binds, read from the host.

The service definitions tracked in the repository name no address: the launch daemon's (macOS)
and the systemd unit's (Linux) ``--address`` and ``--port`` values are placeholders. Each host
keeps its own in one file only root can write (``/Library/FactoryGateway/etc/listen`` on macOS,
``/etc/factory-gateway/listen`` on Linux), holding one line, ``<address> <port>``. The install
scripts render the definition the service manager loads from the tracked one and that file. The
reconfigure scripts check that the installed definition still binds what the file says. They run
this module with the release's Python, as root, before anything changes::

    python -I -m botcore_factory.gateway.listen render --listen F --template T --out O
    python -I -m botcore_factory.gateway.listen check --listen F --plist P
    python -I -m botcore_factory.gateway.listen url --plist P

and, for a systemd unit, ``render --format systemd`` and ``--unit U`` in place of ``--plist P``.

The address must pass ``check_bind_address``, the rule ``serve`` applies without
``--allow-any-address``, so a file the daemon would refuse is refused before it stops.
"""

from __future__ import annotations

import ctypes
import errno
import ipaddress
import os
import plistlib
import shlex
import stat
import sys
from collections.abc import Callable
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


def _url(bound: tuple[str, str], name: str) -> str:
    address, port = bound
    try:
        parsed = Listen(str(ipaddress.ip_address(address)), int(port))
    except ValueError:
        raise ListenError(f"{name} binds {address!r} {port!r}, not an address and port") from None
    host = f"[{parsed.address}]" if ":" in parsed.address else parsed.address
    return f"http://{host}:{parsed.port}/owner/call"


def owner_url(plist: bytes, name: str = "the launch daemon") -> str:
    """The owner route's URL on the address and port the plist binds, IPv6 in brackets."""
    return _url(_bound(plist, name), name)


def _check_bound(named: tuple[str, str], listen: Listen, name: str) -> None:
    want = (listen.address, str(listen.port))
    if named != want:
        raise ListenError(
            f"{name} binds {named[0]} {named[1]}, but the listen file says {want[0]} {want[1]}: "
            "install again (the runbook's Update the code) to bind the listen file's"
        )


def check(installed: bytes, listen: Listen, name: str = "the installed launch daemon") -> None:
    """Refuse an installed plist that binds other than what the listen file says."""
    _check_bound(_bound(installed, name), listen, name)


# --- the systemd unit (Linux)

#: The unit section that holds the service's command line and account.
SERVICE_SECTION = "Service"


def service_settings(unit: bytes, name: str = "the unit") -> dict[str, list[str]]:
    """The ``[Service]`` section's settings: each key's values in the order they are set.

    As much of systemd's unit syntax as the tracked unit uses: ``#`` and ``;`` comments,
    ``[Section]`` headers, ``Key=value`` lines and a trailing backslash that continues a line
    (not an escaped one, nor one followed by whitespace, and never past a blank line).
    A key set twice keeps both values, so a second ``ExecStart`` or ``User`` is seen.
    """
    try:
        text = unit.decode("utf-8")
    except UnicodeDecodeError:
        raise ListenError(f"{name} is not UTF-8") from None
    settings: dict[str, list[str]] = {}
    section: str | None = None
    found = False
    pending = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line and pending:
            # systemd ends the continued line here and reads what follows as a line of its own,
            # so the rest of the command would not reach the service.
            raise ListenError(f"{name} has a blank line inside a continued line")
        if not line or line.startswith(("#", ";")):
            continue
        # An odd run of backslashes at the very end continues the line; an even one ends in an
        # escaped backslash, and whitespace after it ends the line, as systemd reads it.
        if (len(raw) - len(raw.rstrip("\\"))) % 2:
            pending += line[:-1].rstrip() + " "
            continue
        line, pending = pending + line, ""
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            found = found or section == SERVICE_SECTION
            continue
        key, equals, value = line.partition("=")
        if not equals or not key.strip():
            raise ListenError(f"{name} has a line that is not Key=value: {line!r}")
        if section == SERVICE_SECTION:
            settings.setdefault(key.strip(), []).append(value.strip())
    if pending:
        raise ListenError(f"{name} ends inside a continued line")
    if not found:
        raise ListenError(f"{name} has no [{SERVICE_SECTION}] section")
    return settings


def _exec_start(unit: bytes, name: str) -> list[str]:
    values = service_settings(unit, name).get("ExecStart", [])
    if len(values) != 1:
        raise ListenError(
            f"{name} must set ExecStart once in [{SERVICE_SECTION}]; it sets it {len(values)} times"
        )
    try:
        args = shlex.split(values[0])
    except ValueError:
        raise ListenError(f"{name}'s ExecStart does not parse") from None
    if not args:
        raise ListenError(f"{name}'s ExecStart is empty")
    return args


def _unit_bound(unit: bytes, name: str) -> tuple[str, str]:
    args = _exec_start(unit, name)
    return args[_value_index(args, ADDRESS_FLAG, name)], args[_value_index(args, PORT_FLAG, name)]


def render_unit(template: bytes, listen: Listen, name: str = "the staged unit") -> bytes:
    """The unit with its two placeholders replaced by the host's address and port.

    Each placeholder must be ExecStart's value for its flag and appear nowhere else, so the
    replacement changes nothing but the two values; a template that already names an address
    or port is refused.
    """
    args = _exec_start(template, name)
    text = template.decode("utf-8")
    for flag, placeholder, value in (
        (ADDRESS_FLAG, ADDRESS_PLACEHOLDER, listen.address),
        (PORT_FLAG, PORT_PLACEHOLDER, str(listen.port)),
    ):
        index = _value_index(args, flag, name)
        if args[index] != placeholder:
            raise ListenError(
                f"{name} names {flag} {args[index]!r}; the tracked unit carries "
                f"{placeholder!r} and the host's value comes from the listen file"
            )
        if text.count(placeholder) != 1:
            raise ListenError(
                f"{name} names {placeholder!r} {text.count(placeholder)} times; only "
                f"ExecStart's {flag} may"
            )
        text = text.replace(placeholder, value)
    rendered = text.encode("utf-8")
    _check_bound(_unit_bound(rendered, name), listen, name)
    return rendered


def unit_owner_url(unit: bytes, name: str = "the unit") -> str:
    """The owner route's URL on the address and port the unit binds, IPv6 in brackets."""
    return _url(_unit_bound(unit, name), name)


def check_unit(installed: bytes, listen: Listen, name: str = "the installed unit") -> None:
    """Refuse an installed unit that binds other than what the listen file says."""
    _check_bound(_unit_bound(installed, name), listen, name)


@click.group("listen")
def main() -> None:
    """Render or check the launch daemon or systemd unit against the host's listen file."""


_listen_option = click.option(
    "--listen", "listen_file", required=True, type=click.Path(path_type=Path)
)


def _read_bytes(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError as exc:
        raise click.ClickException(f"{path} cannot be read: {exc.strerror}") from None


_FORMATS: dict[str, Callable[[bytes, Listen], bytes]] = {
    "plist": render,
    "systemd": render_unit,
}


@main.command("render")
@_listen_option
@click.option("--template", required=True, type=click.Path(path_type=Path))
@click.option("--out", required=True, type=click.Path(path_type=Path))
@click.option(
    "--format",
    "kind",
    type=click.Choice(list(_FORMATS)),
    default="plist",
    show_default=True,
    help="A launch daemon (macOS) or a systemd unit (Linux)",
)
def render_command(listen_file: Path, template: Path, out: Path, kind: str) -> None:
    """Write the definition the service manager will load: the template with the listen
    file's values."""
    try:
        data = _FORMATS[kind](_read_bytes(template), read_listen(listen_file, REQUIRED_OWNER))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None
    out.write_bytes(data)


_plist_option = click.option(
    "--plist", "plist_file", default=None, type=click.Path(path_type=Path), help="macOS"
)
_unit_option = click.option(
    "--unit", "unit_file", default=None, type=click.Path(path_type=Path), help="Linux"
)


def _definition(plist_file: Path | None, unit_file: Path | None) -> tuple[bytes, bool]:
    """The installed definition's bytes, and whether it is a systemd unit."""
    if unit_file is not None and plist_file is None:
        return _read_bytes(unit_file), True
    if plist_file is not None and unit_file is None:
        return _read_bytes(plist_file), False
    raise click.UsageError("Pass --plist (a launch daemon) or --unit (a systemd unit), not both")


@main.command("check")
@_listen_option
@_plist_option
@_unit_option
def check_command(listen_file: Path, plist_file: Path | None, unit_file: Path | None) -> None:
    """Exit non-zero if the installed definition binds other than the listen file says."""
    data, is_unit = _definition(plist_file, unit_file)
    try:
        (check_unit if is_unit else check)(data, read_listen(listen_file, REQUIRED_OWNER))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None


@main.command("url")
@_plist_option
@_unit_option
def url_command(plist_file: Path | None, unit_file: Path | None) -> None:
    """Print the owner route's URL on what the definition binds, which confirms the start."""
    data, is_unit = _definition(plist_file, unit_file)
    try:
        click.echo(unit_owner_url(data) if is_unit else owner_url(data))
    except ListenError as exc:
        raise click.ClickException(str(exc)) from None


if __name__ == "__main__":
    sys.exit(main())
