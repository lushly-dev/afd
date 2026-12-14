Reader: Author and deployer.

# Install Umbel

Each GitHub release ships one archive per supported platform containing two binaries: `umbel-first-party` (the host CLI and MCP server with the component and mounted loaders enabled) and `umbel-hook` (the harness capture adapter).

## Supported release archives

| Platform | Target triple | Archive | PostgreSQL support |
| --- | --- | --- | --- |
| Linux x86_64 (glibc 2.39+) | `x86_64-unknown-linux-gnu` | `umbel-<version>-x86_64-unknown-linux-gnu.tar.gz` | Included |
| Linux AArch64 (glibc 2.39+) | `aarch64-unknown-linux-gnu` | `umbel-<version>-aarch64-unknown-linux-gnu.tar.gz` | Included |
| macOS (Apple Silicon + Intel universal) | `universal-apple-darwin` | `umbel-<version>-universal-apple-darwin.tar.gz` | Included |
| Windows x86_64 | `x86_64-pc-windows-msvc` | `umbel-<version>-x86_64-pc-windows-msvc.zip` | Not included (embedded stores only) |

These examples target the forthcoming `0.1.0-preview.1` archives. Until they are published, use a version and platform listed on the [releases page](https://github.com/lushly-dev/afd/releases). Windows archives start with this preview.

## 1. Download, verify checksum, and unpack (Linux and macOS)

<!-- guide-walk: install -->
```sh
VERSION="${UMBEL_VERSION:-0.1.0-preview.1}"
TAG="umbel-v${VERSION}"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  TARGET="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64) TARGET="aarch64-unknown-linux-gnu" ;;
  Darwin-*)      TARGET="universal-apple-darwin" ;;
esac
ARCHIVE="umbel-${VERSION}-${TARGET}.tar.gz"
curl -fsSLO "https://github.com/lushly-dev/afd/releases/download/${TAG}/${ARCHIVE}"
curl -fsSLO "https://github.com/lushly-dev/afd/releases/download/${TAG}/SHA256SUMS"
grep "  ${ARCHIVE}\$" SHA256SUMS | (command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -)
mkdir -p "${HOME}/.local/bin"
tar -xzf "${ARCHIVE}" -C "${HOME}/.local/bin" --strip-components=1 \
  "umbel-${VERSION}-${TARGET}/umbel-first-party" \
  "umbel-${VERSION}-${TARGET}/umbel-hook"
export PATH="${HOME}/.local/bin:${PATH}"
umbel-first-party --version
umbel-hook --version
```

This downloads the release archive and `SHA256SUMS`, verifies the archive's SHA-256 digest, unpacks `umbel-first-party` and `umbel-hook` into `~/.local/bin`, and prints both version lines.

## 2. Verify the GitHub build attestation (optional)

<!-- not-run: requires GitHub CLI network verification against a published release attestation -->
```sh
gh attestation verify "${ARCHIVE}" \
  --repo lushly-dev/afd \
  --signer-workflow lushly-dev/afd/.github/workflows/publish-umbel.yml \
  --source-ref "refs/tags/${TAG}"
```

This verifies the Sigstore provenance attestation produced by `publish-umbel.yml` for the exact release tag.

## 3. Initialize a workspace and run `workspace doctor`

<!-- guide-walk: run -->
```sh
umbel-first-party init ./my-ws
umbel-first-party --workspace ./my-ws workspace doctor
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "healthy": true
  }
}
```

`init` creates `./my-ws/umbel.toml` (`config_version = 10`), and `workspace doctor` exits `0` with `"healthy": true`.

## 4. Check the harness hook binary

<!-- guide-walk: run -->
```sh
umbel-hook print-settings claude-code --workspace "$(pwd)/my-ws"
```

This prints the Claude Code hook JSON referencing your workspace without modifying any harness file.

## Platform notes

### macOS

Release binaries currently ship unsigned with checksums and GitHub attestations (until signing identities are configured). If Gatekeeper quarantines a downloaded archive or binary, clear the quarantine attribute after verifying the checksum and attestation:

<!-- not-run: macOS-specific Gatekeeper command for browser-downloaded binaries -->
```sh
xattr -dr com.apple.quarantine ~/.local/bin/umbel-first-party ~/.local/bin/umbel-hook
```

This removes the macOS quarantine attribute so the verified binaries can run.

### Windows

Unpack the `.zip` archive after verifying `SHA256SUMS` and add the directory containing `umbel-first-party.exe` and `umbel-hook.exe` to your `PATH`:

<!-- not-run: Windows PowerShell install flow -->
```powershell
$Version = "0.1.0-preview.1"
$Stem = "umbel-$Version-x86_64-pc-windows-msvc"
$Archive = "$Stem.zip"
Expand-Archive $Archive -DestinationPath "$env:LOCALAPPDATA\umbel" -Force
& "$env:LOCALAPPDATA\umbel\$Stem\umbel-first-party.exe" --version
& "$env:LOCALAPPDATA\umbel\$Stem\umbel-hook.exe" --version
```

This unpacks the Windows executables and prints both version lines.

- **SmartScreen:** Because releases currently ship unsigned, Windows SmartScreen may prompt on first launch; verify the checksum and attestation first.
- **Antivirus exclusion:** Exclude your workspace's `state/` directory from real-time antivirus scanning (Microsoft Defender or third-party scanners). Every journal append reopens `state/journal.jsonl`, and real-time scanning adds several milliseconds per call.
- **File permissions:** Umbel creates key files, `http.token`, and embedded stores with owner-only DACLs (`SYSTEM`, `Administrators`, and your user), which `workspace doctor` checks in `keys.present` and `stores.memory_modes`.

## Container image

Linux deployments can also run the two-platform (`linux/amd64` and `linux/arm64`) OCI image from GitHub Container Registry:

<!-- not-run: requires Docker/Podman daemon and GHCR network pull -->
```sh
docker run --rm -i -v umbel-data:/data ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.1 serve --stdio --init-if-empty
```

This initializes `/data` on first start and serves MCP over stdio as unprivileged user `10001:10001`.
