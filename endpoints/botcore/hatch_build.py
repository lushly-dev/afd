"""Package the provenance records: adaptations.json assembled, its digest stamped in the envelope.

The repository's provenance.json holds the digests of the frozen manifests only: adaptations.json
changes with every edit, and its digest line made any two branches that recorded different files
conflict (lushly-dev/afd#1610). Nor does the repository hold adaptations.json: each recorded file's
row is its own file under provenance/adaptations/, so branches that record different files never
touch the same one (lushly-dev/afd#4787). The wheel and sdist carry all four records under
src/botcore/provenance/, adaptations.json assembled from those rows (verify_provenance.py's
`repository_records`) and the envelope stamped with its digest. An sdist carries no rows: a wheel
built from it ships the sdist's assembled records, stamped again from the same bytes.
`scripts/verify_provenance.py --artifacts` checks a built artifact. Editable installs ship no
records, so nothing is assembled or stamped for them.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import tempfile
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface

RECORDS = "src/botcore/provenance"
NAMES = (
    "provenance.json",
    "upstream-selected.json",
    "staged-input-allowlist.json",
    "adaptations.json",
)


def stamp(envelope: bytes, adaptations: bytes) -> bytes:
    """The envelope with adaptations.json's digest, in the records' serialization."""
    value = json.loads(envelope)
    value["records"]["adaptations"]["sha256"] = hashlib.sha256(adaptations).hexdigest()
    return (json.dumps(value, indent=2) + "\n").encode()


def records(root: Path) -> dict[str, bytes]:
    """The four records to ship: assembled from the repository's rows, or an sdist's as built."""
    if (root / "provenance/adaptations").is_dir():
        path = root / "scripts/verify_provenance.py"
        spec = importlib.util.spec_from_file_location("botcore_build_provenance", path)
        verifier = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(verifier)
        return verifier.repository_records(root / "provenance")
    return {name: (root / RECORDS / name).read_bytes() for name in NAMES}


class ProvenanceStampHook(BuildHookInterface):
    PLUGIN_NAME = "custom"

    def initialize(self, version: str, build_data: dict) -> None:
        if self.target_name not in {"wheel", "sdist"} or version == "editable":
            return
        payloads = records(Path(self.root))
        manifest = json.loads(payloads["provenance.json"])["records"]["adaptations"]["manifest"]
        payloads["provenance.json"] = stamp(payloads["provenance.json"], payloads[manifest])
        self._stamped = Path(tempfile.mkdtemp(prefix="botcore-provenance-"))
        for name, raw in payloads.items():
            target = self._stamped / name
            target.write_bytes(raw)
            # A file outside the root replaces any project file at the same distribution path.
            build_data["force_include"][str(target)] = f"{RECORDS}/{name}"

    def finalize(self, version: str, build_data: dict, artifact_path: str) -> None:
        stamped = getattr(self, "_stamped", None)
        if stamped is not None:
            shutil.rmtree(stamped, ignore_errors=True)
