"""Check the packaged extension, including files selected implicitly by vsce."""

import json
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile


def check(package):
    with ZipFile(package) as archive:
        manifest = ElementTree.fromstring(archive.read("extension.vsixmanifest"))
        identity = manifest.find(".//{*}Identity")
        if identity is None or identity.get("TargetPlatform"):
            raise ValueError("Expected a universal VSIX")
        config = json.loads(archive.read("extension/package.json"))
        if (identity.get("Publisher"), identity.get("Id")) != ("zgdllt", "brain-studio"):
            raise ValueError("Expected the existing zgdllt.brain-studio extension ID")
        if config.get("displayName") != "EFC Studio":
            raise ValueError("Expected the EFC Studio display name")
        repository = config.get("repository", {})
        if repository.get("url") != "https://github.com/embodied-fc/studio.git":
            raise ValueError("Expected the embodied-fc/studio repository")
        editors = config["contributes"]["customEditors"]
        if [e["viewType"] for e in editors] != ["brainStudio.source"]:
            raise ValueError("Only the source editor should be registered")
        contributes = config["contributes"]
        activity = contributes["viewsContainers"]["activitybar"]
        view = contributes["views"]["efcStudio"]
        welcome = {item["view"]: item["contents"] for item in contributes["viewsWelcome"]}
        if (activity[0]["title"] != "EFC Studio" or "brainStudio.home" not in {item["id"] for item in view}
                or "command:brainStudio.createProject" not in welcome.get("brainStudio.home", "")
                or "workspaceContains:.efc-studio.json" not in config["activationEvents"]):
            raise ValueError("Missing EFC Studio project creation entry point")
        if ("brainStudio.teamProject" not in {item["id"] for item in view}
                or "workspaceContains:efc.yaml" not in config["activationEvents"]):
            raise ValueError("Missing Team Project view or activation")
        if {activity[0]["icon"], *(item["icon"] for item in view)} != {"media/efc-studio.svg"}:
            raise ValueError("Expected the EFC mark for the activity bar and both views")
        if config.get("icon") != "media/icon.png":
            raise ValueError("Expected the EFC Studio extension listing icon")
        if identity.get("Version") != config["version"]:
            raise ValueError("Extension version differs from the VSIX identity")
        license_asset = manifest.find(".//{*}Asset[@Type='Microsoft.VisualStudio.Services.Content.License']")
        if config.get("license") != "SEE LICENSE IN LICENSE.txt" or (
            license_asset is None or license_asset.get("Path") != "extension/LICENSE.txt"
        ):
            raise ValueError("Expected the Studio license in the extension metadata")
        canonical_license = (Path(__file__).resolve().parents[1] / "LICENSE").read_bytes()
        for path in ("extension/LICENSE.txt", "extension/out/lab/LICENSE", "extension/out/templates/starter-team/LICENSE"):
            if archive.read(path) != canonical_license:
                raise ValueError(f"Incorrect packaged license: {path}")
        names = set(archive.namelist())
        notice_prefix = "extension/out/licenses/"
        notices = archive.read(notice_prefix + "THIRD_PARTY_NOTICES.txt").decode("utf-8").splitlines()[2:]
        attributed = set()
        for notice in notices:
            package_name, files = notice.split(": ", 1)
            attributed.add(package_name.rsplit("@", 1)[0])
            for file in files.split(", "):
                if not archive.read(notice_prefix + file).strip():
                    raise ValueError(f"Empty license for {package_name}")
        expected = {"yaml", "react", "react-dom", "@xyflow/react", "lucide-react",
                    "@fontsource-variable/dm-sans", "@fontsource/ibm-plex-mono"}
        if expected - attributed:
            raise ValueError(f"Missing third-party notices: {sorted(expected - attributed)}")
        trainer_files = {
            "ao.py", "decision/train.py", "team/train.py", "end-to-end/train.py", "end-to-end/balance.py",
        }
        runtime_prefix = "extension/out/adapters/runtime/"
        runtime_files = {name.removeprefix(runtime_prefix) for name in names
                         if name.startswith(runtime_prefix) and not name.endswith("/")}
        expected_runtime = {"__init__.py", "graph.py", "inputs.py"}
        if runtime_files != expected_runtime:
            raise ValueError(f"Unexpected runtime adapters: {sorted(runtime_files ^ expected_runtime)}")
        trainer_prefix = "extension/out/trainers/"
        packaged_trainers = {name.removeprefix(trainer_prefix) for name in names
                             if name.startswith(trainer_prefix) and not name.endswith("/")}
        if trainer_files != packaged_trainers:
            raise ValueError(f"Unexpected trainer files: {sorted(trainer_files ^ packaged_trainers)}")
        source_trainers = Path(__file__).resolve().parents[1] / "trainers"
        for file in trainer_files:
            if archive.read(trainer_prefix + file) != (source_trainers / file).read_bytes():
                raise ValueError(f"Stale trainer file: {file}")
        if "brainStudio.training.experiment" not in {item["command"] for item in contributes["commands"]}:
            raise ValueError("Missing experimental trainer command")
        required = {"extension/out/" + file for file in (
            "licenses/yaml.txt",
            "extension.cjs", "web/main.js", "web/main.css", "training/training-kit.js", "training/training-kit.css", "brain/native.py",
            "adapters/runtime/graph.py", "adapters/t2/runtime.py",
            "lab/pyproject.toml", "lab/uv.lock", "lab/efc_lab/cli.py", "lab/efc_lab/studio.py",
            "lab/efc_lab/dsl_cli.py", "lab/efc_lab/native/pool.cpp",
            "lab/source_trace.cjs", "jobs/index.cjs", "docs/team-project.md", "docs/playtest.md",
        )}
        required |= {"extension/" + file for file in (
            activity[0]["icon"], config["icon"], "templates/python-starter/main.py", "templates/python-starter/README.md",
            "templates/team-container/efc.yaml", "templates/team-container/start.sh", "templates/team-container/README.md",
            "templates/python-soccer/README.md", "templates/cpp-soccer/football_nodes.pyi",
            "examples/python-source/striker.py", "examples/python-source/utility.py",
            "examples/python-source/tree.xml", "examples/cpp-source/decision.py",
            "examples/cpp-source/football.cpp", "examples/cpp-source/README.md",
        )}
        if required - names:
            raise ValueError(f"Missing runtime files: {sorted(required - names)}")
        snapshot = Path(__file__).resolve().parents[1] / "templates/starter-team"
        prefix = "extension/out/templates/starter-team/"
        starter_files = {name.removeprefix(prefix) for name in names if name.startswith(prefix) and not name.endswith("/")}
        starter_entry_points = {
            "efc.yaml", "efc_starter_team/strategy.py", "efc_starter_team/playtest.py",
            "scripts/build_playtest.py", "gitignore.template",
        }
        if starter_entry_points - starter_files:
            raise ValueError(f"Missing Starter Team entry points: {sorted(starter_entry_points - starter_files)}")
        expected_starter_files = {
            file.relative_to(snapshot).as_posix() for file in snapshot.rglob("*")
            if file.is_file() and "__pycache__" not in file.parts
        }
        if starter_files != expected_starter_files:
            raise ValueError(
                f"Unexpected Starter Team template content: missing {sorted(expected_starter_files - starter_files)}, "
                f"extra {sorted(starter_files - expected_starter_files)}"
            )
        for file in starter_files:
            if archive.read(prefix + file) != (snapshot / file).read_bytes():
                raise ValueError(f"Stale Starter Team template file: {file}")
        if b'efc = "efc_lab.cli:main"' in archive.read("extension/out/lab/pyproject.toml"):
            raise ValueError("The Python backend must not shadow the Studio CLI")
        for name in names:
            if name.startswith("extension/out/lab/") and ({".venv", "runs", "__pycache__"} & set(name.split("/"))):
                raise ValueError(f"Unexpected local training data: {name}")
            if name in {"extension/out/adapters/runtime/pilot.py", "extension/out/adapters/t2/live.py"}:
                raise ValueError(f"Unexpected retired Pilot adapter: {name}")
            if name.endswith((".brain.json", ".exe", ".node", ".dylib", ".dll", ".so", ".pyd", "/brain_bp")):
                raise ValueError(f"Unexpected legacy graph or platform binary: {name}")
        print(f"Universal EFC Studio {config['version']}: {len(names)} entries")


if __name__ == "__main__":
    check(Path(__file__).resolve().parents[1] / "efc-studio.vsix")
