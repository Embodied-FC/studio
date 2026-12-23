"""Prepare a local Starter Team snapshot or explicitly reload its running graph."""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path
from time import monotonic, sleep, time
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]


def prepare(session, sdk):
    from efc_starter_team.playtest import BLUEPRINT, GRAPH, MANIFEST_SCHEMA, Strategy, atomic_json

    manifest = session / "match.json"
    if manifest.exists():
        raise ValueError(f"Playtest was already prepared: {session}")
    runtime = session / "team"
    package = runtime / "efc_starter_team"
    runtime.mkdir()
    package.mkdir()
    try:
        for file in sorted((ROOT / package.name).glob("*.py")):
            if file.is_symlink() or not file.is_file():
                raise ValueError(f"Playtest needs regular project source: {file}")
            source = file.read_bytes()
            compile(source, str(file), "exec", dont_inherit=True)
            (package / file.name).write_bytes(source)
        (runtime / "config").mkdir()
        shutil.copyfile(ROOT / "config" / "five.yaml", runtime / "config" / "five.yaml")
        strategy = Strategy.load(runtime / BLUEPRINT)
        atomic_json(manifest, {
            "schema": MANIFEST_SCHEMA, "projectRoot": str(ROOT), "runtimeRoot": str(runtime),
            "sdkPath": str(sdk), "source": str(ROOT / BLUEPRINT), "sourceHash": strategy.source_hash,
            "graph": GRAPH, "factory": "efc_starter_team:create_pilot",
        })
    except BaseException:
        shutil.rmtree(runtime)
        raise
    print(f"Prepared {manifest}")


def reload(session, sdk):
    from efc_starter_team.playtest import (
        ACTIVE_FILE, BLUEPRINT, MANIFEST_SCHEMA, REQUEST_FILE, RESPONSE_FILE, Strategy, atomic_json, read_json,
    )

    manifest = read_json(session / "match.json")
    if (manifest.get("schema") != MANIFEST_SCHEMA or manifest.get("projectRoot") != str(ROOT)
            or manifest.get("sdkPath") != str(sdk)):
        raise ValueError("Playtest session does not belong to this project and SDK")
    previous = read_json(session / ACTIVE_FILE)
    revisions = session / "revisions"
    revisions.mkdir(exist_ok=True)
    request_id = uuid4().hex
    staged = revisions / f"{request_id}.py"
    staged.write_bytes((ROOT / BLUEPRINT).read_bytes())
    try:
        strategy = Strategy.load(staged)
    except BaseException:
        staged.unlink()
        raise
    if strategy.source_hash == previous["sourceHash"]:
        staged.unlink()
        print("This version of the strategy is already running")
        return
    atomic_json(session / REQUEST_FILE, {
        "requestId": request_id, "sourceHash": strategy.source_hash, "expiresAt": time() + 8,
    })
    end = monotonic() + 8
    while monotonic() < end:
        try:
            response = read_json(session / RESPONSE_FILE)
        except FileNotFoundError:
            response = None
        if response and response.get("requestId") == request_id:
            if not response.get("ok"):
                raise ValueError(f"Previous strategy is still running. {response.get('error', 'Reload failed')}")
            active = read_json(session / ACTIVE_FILE)
            if active.get("requestId") != request_id or active.get("sourceHash") != strategy.source_hash:
                raise ValueError("Reload was acknowledged but the active strategy has changed")
            print(f"Active strategy revision {active['revision']}: {active['tracePath']}")
            return
        sleep(0.05)
    raise ValueError("Arena did not acknowledge the strategy reload; check whether this match is still running")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session-root", required=True, type=Path)
    parser.add_argument("--studio-root", required=True, type=Path)
    parser.add_argument("--reload", action="store_true")
    args = parser.parse_args()
    try:
        sdk = args.studio_root.resolve(strict=True)
        if not (sdk / "brain" / "__init__.py").is_file():
            raise ValueError(f"Could not find the Studio Python SDK in {sdk}")
        sys.path[:0] = [str(ROOT), str(sdk)]
        session = args.session_root.resolve()
        session.mkdir(parents=True, exist_ok=True)
        (reload if args.reload else prepare)(session, sdk)
    except Exception as exc:
        parser.exit(1, f"Starter Team Playtest build failed: {exc}\n")


if __name__ == "__main__":
    main()
