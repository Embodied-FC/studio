#!/usr/bin/env python3
"""Replay an ordered input tape through the T2 production tree and stream native teacher JSONL."""

from __future__ import annotations

import argparse
from contextlib import contextmanager, nullcontext
import hashlib
import json
import mmap
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
from xml.etree import ElementTree


ISOLATION = {
    "game_control_ip": "127.0.0.1",
    "telemetry.enable": "false",
    "vision.use_tcp_stream": "false",
    "rerunLog.enable_tcp": "false",
    "rerunLog.enable_file": "false",
    "communication.adaptive_send.enable": "false",
    "debug.low_frequency_status.enable": "false",
}
ROLES = ("striker", "defender", "goal_keeper")
POLICY_DOMAINS = ("game", "skills", "strategy", "team", "graph")
POLICY_MARKER = re.compile(
    rb"brain-policy-v1:[a-f0-9]{64}:(?:[a-f0-9]{64}|none):[a-f0-9]{64}:native(?:_trace)?(?=\x00|\Z)"
)


class RuntimeErrorDetail(RuntimeError):
    pass


class Stopped(KeyboardInterrupt):
    pass


class Shutdown:
    def __init__(self):
        self.requested = False
        self.deferred = False
        self.interrupted = False

    def request(self, _signal, _frame):
        if self.requested:
            return
        self.requested = True
        if self.deferred:
            self.interrupted = True
        else:
            raise Stopped()

    @contextmanager
    def protect_child_handle(self):
        self.deferred = True
        try:
            yield
        finally:
            self.deferred = False
        if self.interrupted:
            self.interrupted = False
            raise Stopped()


def ros_options(options):
    return [argument for key, value in options.items() for argument in ("-p", f"{key}:={value}")]


def validate_source(source, tree, graph):
    """Check the exact source document and tree before running production MainTree."""
    source = source.resolve()
    visited = {}

    def includes(path):
        path = path.resolve()
        if path in visited:
            return
        root = ElementTree.parse(path).getroot()
        visited[path] = root
        for include in root.findall("./include"):
            target = include.get("path")
            if target is None or include.get("ros_pkg"):
                raise RuntimeErrorDetail(f"Cannot resolve non-file include in {path}")
            includes(path.parent / target)

    includes(tree)
    if source not in visited:
        raise RuntimeErrorDetail(f"{source} is not loaded by {tree}")
    if not any(node.get("ID") == graph for node in visited[source].findall("./BehaviorTree")):
        raise RuntimeErrorDetail(f"{source} does not define BehaviorTree {graph!r}")


def policy_stat(path, *, missing_ok=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if missing_ok:
            return None
        raise RuntimeErrorDetail(f"缺少原生策略文件：{path}") from None
    if stat.S_ISLNK(info.st_mode) or path.resolve() != path:
        raise RuntimeErrorDetail(f"原生策略文件必须位于工作区内，不能通过符号链接：{path}")
    return info


def policy_text(path):
    before = policy_stat(path)
    limit = 2_000_000
    if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
        raise RuntimeErrorDetail(f"原生策略文件类型无效或超过大小限制：{path}")
    stamp = lambda info: (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        expected = stamp(before)
        if expected != stamp(os.fstat(stream.fileno())) or expected != stamp(policy_stat(path)):
            raise RuntimeErrorDetail(f"原生策略文件读取期间变化：{path}")
        data = stream.read(limit + 1)
        if len(data) != before.st_size or expected != stamp(os.fstat(stream.fileno())):
            raise RuntimeErrorDetail(f"原生策略文件读取期间变化：{path}")
    return data.decode("utf-8-sig")


def local_policy_paths(workspace):
    def walk(directory, *, missing_ok=False):
        info = policy_stat(directory, missing_ok=missing_ok)
        if info is None:
            return
        if not stat.S_ISDIR(info.st_mode):
            raise RuntimeErrorDetail(f"原生策略目录无效：{directory}")
        for path in sorted(directory.iterdir()):
            if path.name == "__pycache__":
                continue
            info = policy_stat(path)
            if stat.S_ISDIR(info.st_mode):
                yield from walk(path)
            elif path.suffix == ".py" and not path.name.endswith("_nodes.py"):
                if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", path.stem):
                    raise RuntimeErrorDetail(f"无效的原生策略文件名：{path}")
                yield path

    paths = {}
    for domain in POLICY_DOMAINS:
        for path in walk(workspace / "src/brain/src" / domain, missing_ok=True):
            if path.stem in paths:
                raise RuntimeErrorDetail(f"原生策略文件名重复：{paths[path.stem]} 和 {path}")
            paths[path.stem] = path
    return paths.values()


def verify_compiled_policies(workspace, binary, *, trace_branches=False):
    """Match the linked policies, not timestamps or possibly newer build headers."""
    workspace = workspace.resolve(strict=True)
    wiring = workspace / "src/brain/cmake/policy_graphs.cmake"
    status = policy_stat(wiring, missing_ok=True)
    sources = local_policy_paths(workspace)
    with binary.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as image:
        linked = set(POLICY_MARKER.findall(image))
    if status is None:
        if trace_branches or sources or linked:
            raise RuntimeErrorDetail(f"缺少原生策略构建文件：{wiring}")
        return  # Historical T2 checkouts have no compiled Python policy layer.
    if not stat.S_ISREG(status.st_mode):
        raise RuntimeErrorDetail(f"原生策略构建文件无效：{wiring}")
    from brain.native import binding_digest, compiler_digest
    from brain.source import binding_names

    old = workspace / "tools/brain_studio/source"
    legacy = not sources and policy_stat(old, missing_ok=True) is not None
    if legacy:
        sources = [old / f"{name}.py" for name in ("striker", "receiver", "leaves", "chase")]
    compiler = compiler_digest()
    mode = "native_trace" if trace_branches else "native"
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    expected = {}
    for source in sources:
        text = policy_text(source)
        if legacy:
            catalog = digest(policy_text(old / "t2_nodes.pyi"))
        elif source.parent == workspace / "src/brain/src/graph":
            modules = binding_names(text)
            if any(not re.fullmatch(r"node\.[A-Za-z]\w*_nodes", name, re.ASCII) for name in modules):
                raise RuntimeErrorDetail(f"{source}: 请从 node 包显式导入原生节点")
            catalog = binding_digest({
                name: policy_text(source.parent.parent / "node" / f"{name.split('.')[1]}.pyi")
                for name in modules
            })
        else:
            binding = f"{source.stem}_nodes"
            stub = source.with_name(f"{binding}.pyi")
            present = policy_stat(stub, missing_ok=True) is not None
            if binding_names(text) != ([binding] if present else []):
                raise RuntimeErrorDetail(f"{source}: C++ 节点必须使用同目录的 {stub.name}，请检查签名并重新构建。")
            catalog = digest(policy_text(stub)) if present else "none"
        marker = f"brain-policy-v1:{digest(text)}:{catalog}:{compiler}:{mode}".encode()
        if marker in expected:
            raise RuntimeErrorDetail(f"原生策略身份重复：{expected[marker]} 和 {source}")
        expected[marker] = source.relative_to(workspace).as_posix()
    if not expected:
        raise RuntimeErrorDetail(f"{workspace}: 未找到原生策略，请检查图源码并重新构建。")
    if linked != expected.keys():
        stale = ", ".join(sorted(expected[key] for key in expected.keys() - linked))
        raise RuntimeErrorDetail(
            f"{binary}: 原生策略与当前蓝图、节点签名、SDK 编译器或追踪模式不一致"
            f"（{stale or '多余的旧策略'}）。请使用当前 EFC Studio SDK 重新构建 {binary.name}。")


def find_binary(native, name, workspace):
    for relative in (f"build/brain/{name}", f"install/lib/brain/{name}",
                     f"install/brain/lib/brain/{name}"):
        path = native / relative
        if path.is_file() and os.access(path, os.X_OK):
            verify_compiled_policies(workspace, path)
            return path
    raise RuntimeErrorDetail(f"No executable {name} in {native}; use a built T2 workspace for --native")


def build_prefixes(native):
    cache = native / "build/brain/colcon_command_prefix_build.sh.env"
    if not cache.is_file():
        return []
    for line in cache.read_text().splitlines():
        if line.startswith("AMENT_PREFIX_PATH="):
            return [Path(path) for path in line.partition("=")[2].split(os.pathsep) if path]
    return []


def use_python(args):
    explicit = args.python or os.environ.get("BRAIN_T2_PYTHON")
    candidates = [str(prefix / "bin/python") for prefix in build_prefixes(args.native)
                  if (prefix / "lib").is_dir() and (prefix / "share/rclpy").is_dir()]
    target = explicit or next((path for path in candidates if os.access(path, os.X_OK)), None)
    if target:
        executable = shutil.which(target)
        if not executable:
            raise RuntimeErrorDetail(f"T2 Python is not executable: {target}")
        if Path(executable).resolve() != Path(sys.executable).resolve():
            os.execv(executable, [executable, "-B", "-u", __file__, *sys.argv[1:]])


def runtime_env(native, directory, domain, btcpp_prefix=None):
    env = os.environ.copy()
    for key in ("ROS_DISCOVERY_SERVER", "ROS_STATIC_PEERS", "CYCLONEDDS_URI", "ROS_SECURITY_ENABLE",
                "FASTRTPS_DEFAULT_PROFILES_FILE", "FASTDDS_DEFAULT_PROFILES_FILE"):
        env.pop(key, None)
    env.update(ROS_LOCALHOST_ONLY="1", ROS_AUTOMATIC_DISCOVERY_RANGE="LOCALHOST", ROS_DOMAIN_ID=str(domain),
               ROS_HOME=str(directory / "ros"), PYTHONDONTWRITEBYTECODE="1",
               RCUTILS_LOGGING_BUFFERED_STREAM="0", NSUnbufferedIO="YES",
               SKIP_DEFAULT_XML="1")
    install = native / "install"
    prefixes = [install, *sorted(path for path in install.glob("*") if (path / "share").is_dir()),
                *build_prefixes(native), Path(sys.prefix)]
    if btcpp_prefix:
        prefixes.append(btcpp_prefix)
    if underlays := env.get("AMENT_PREFIX_PATH"):
        prefixes.extend(Path(path) for path in underlays.split(os.pathsep) if path)

    def prepend(key, paths):
        entries = [*(str(path) for path in paths if path.is_dir()), *env.get(key, "").split(os.pathsep)]
        env[key] = os.pathsep.join(dict.fromkeys(path for path in entries if path))

    python_version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    prepend("PATH", [Path(sys.prefix) / "bin"])
    prepend("AMENT_PREFIX_PATH", prefixes)
    prepend("PYTHONPATH", [prefix / "lib" / python_version / location for prefix in prefixes
                           for location in ("site-packages", "dist-packages")])
    library_key = "DYLD_FALLBACK_LIBRARY_PATH" if sys.platform == "darwin" else "LD_LIBRARY_PATH"
    prepend(library_key, [prefix / "lib" for prefix in prefixes])
    return env


def native_env(env):
    env = env.copy()
    if sys.platform == "darwin":
        python_version = f"python{sys.version_info.major}.{sys.version_info.minor}"
        libs = sorted((Path(sys.prefix) / "lib").glob(f"lib{python_version}*.dylib"))
        if libs:
            env["DYLD_INSERT_LIBRARIES"] = str(libs[0])
            env["DYLD_FORCE_FLAT_NAMESPACE"] = "1"
    return env


def signal_child_group(process, signum):
    try:
        os.killpg(process.pid, signum)
    except ProcessLookupError:
        pass


@contextmanager
def child(command, directory, env, log, *, shutdown=None, stop_timeout=3):
    protect = shutdown.protect_child_handle if shutdown else nullcontext
    process = None
    try:
        # Do not unwind until the spawned process has a handle to clean up.
        with protect(), log.open("wb") as output:
            process = subprocess.Popen(command, cwd=directory, env=env, stdout=output,
                                       stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                       start_new_session=True)
        yield process
    finally:
        if process is not None:
            with protect():
                signal_child_group(process, signal.SIGTERM)
                try:
                    process.wait(timeout=stop_timeout)
                except subprocess.TimeoutExpired:
                    pass
                finally:
                    # The leader may exit before a descendant in its process group.
                    signal_child_group(process, signal.SIGKILL)
                    process.wait()


def error_tail(path):
    if not path.is_file():
        return ""
    with path.open("rb") as stream:
        stream.seek(max(0, path.stat().st_size - 4096))
        return stream.read().decode(errors="replace").strip()


class TeacherStream:
    def __init__(self, directory, output, studio_unique_leaves=None):
        self.directory = directory
        self.output = output
        self.studio_unique_leaves = studio_unique_leaves
        self.file = None
        self.frames = 0
        self.header = False
        self.footer = None

    def drain(self):
        if self.file is None:
            files = sorted(self.directory.glob("teacher_*.jsonl"))
            if not files:
                return
            if len(files) != 1:
                raise RuntimeErrorDetail("More than one native teacher stream was created")
            self.file = files[0].open("rb")
        while True:
            start = self.file.tell()
            line = self.file.readline()
            if not line.endswith(b"\n"):
                self.file.seek(start)
                return
            row = json.loads(line)
            kind = row.get("kind")
            if not self.header and kind == "header" and row.get("source") == "robocup_T2_native":
                self.header = True
                if self.studio_unique_leaves is not None:
                    row["studioUniqueLeaves"] = self.studio_unique_leaves
                    line = (json.dumps(row, separators=(",", ":")) + "\n").encode()
            elif self.header and not self.footer and kind == "frame":
                self.frames += 1
            elif self.header and not self.footer and kind == "footer":
                self.footer = row
            else:
                raise RuntimeErrorDetail("Unexpected record in native teacher stream")
            self.output.write(line.decode("utf-8"))
            self.output.flush()

    def verify_finished(self):
        if not (self.header and self.frames and self.footer):
            raise RuntimeErrorDetail("Native teacher did not finish with header, frames, and footer")
        if self.footer.get("frames") != self.frames or self.footer.get("write_failed"):
            raise RuntimeErrorDetail("Native teacher reported an incomplete capture")

    def close(self):
        if self.file is not None:
            self.file.close()


def offline(args, directory, capture, shutdown):
    native = find_binary(args.native, "brain_replay", args.workspace)
    calibration = args.workspace / "src/vision/config"
    vision = args.vision_config or calibration / "vision.yaml"
    if not vision.is_file():
        raise RuntimeErrorDetail(f"Missing vision calibration: {vision}; pass --vision-config")
    if not args.tape.is_file():
        raise RuntimeErrorDetail(f"Missing raw T2 input tape: {args.tape}")
    env = native_env(runtime_env(args.native, directory, args.domain, args.btcpp_prefix))
    env["BRAIN_REPLAY_TEACHER"] = str(directory / "teacher")
    options = {
        **ISOLATION,
        "tree_file_path": args.tree,
        "vision_config_path": vision,
        "simulation.use_ground_truth_localization": str(args.ground_truth).lower(),
        "game.player_role": args.role,
        "game.player_id": args.player,
        "vision.htwk_line.enable": "false",
    }
    if (local := vision.with_name("vision_local.yaml")).is_file():
        options["vision_config_local_path"] = local
    command = [native, args.tape, directory / "outputs.jsonl", "--ros-args", "--params-file", args.config]
    if args.params_file:
        command += ["--params-file", args.params_file]
    command += ros_options(options)
    if args.ground_truth:
        print("T2 Offline: using recorded simulator ground-truth localization", file=sys.stderr)
    log = directory / "replay.log"
    with child(command, directory, env, log, shutdown=shutdown) as process:
        while True:
            capture.drain()
            try:
                code = process.wait(timeout=.025)
                break
            except subprocess.TimeoutExpired:
                continue
        capture.drain()
        if code:
            raise RuntimeErrorDetail(f"brain_replay exited ({code}):\n{error_tail(log)}")
    capture.verify_finished()


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "workspace", "native"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--graph", required=True)
    parser.add_argument("--python", help="Python interpreter for the native ROS underlay")
    parser.add_argument("--btcpp-prefix", type=Path, default=os.environ.get("T2_BRAIN_BTCPP_PREFIX"),
                        help="BehaviorTree.CPP install prefix when the build underlay moved")
    parser.add_argument("--tape", type=Path, help="Raw ordered T2 replay input (required), not teacher JSONL")
    for name in ("simulator", "url", "seat"):
        parser.add_argument(f"--{name}", help=argparse.SUPPRESS)
    parser.add_argument("--role", choices=ROLES, default="striker")
    parser.add_argument("--player", type=int, choices=range(1, 8), default=2)
    parser.add_argument("--domain", type=int, choices=range(1, 101), default=0, metavar="1..100")
    parser.add_argument("--params-file", type=Path, help="Additional ROS parameters")
    parser.add_argument("--vision-config", type=Path, help="Recorded vision calibration file")
    parser.add_argument("--ground-truth", action="store_true", help="Use recorded simulator pose")
    parser.add_argument("--studio-index", action="store_true", help="Add a source leaf index to the teacher header")
    parser.add_argument("--stop-on-eof", action="store_true", help="Stop when the owning stdin pipe closes")
    args = parser.parse_args()
    if any(value is not None for value in (args.simulator, args.url, args.seat)):
        parser.error("The local T2 MuJoCo Pilot was retired. Use RoboVerse for live deployment/debugging "
                     "or --tape for offline replay.")
    if args.tape is None:
        parser.error("the following arguments are required: --tape")
    for name in ("source", "workspace", "native", "tape", "params_file",
                 "vision_config", "btcpp_prefix"):
        if path := getattr(args, name):
            setattr(args, name, path.expanduser().resolve())
    trees = args.workspace / "src/brain/src/behaviortree"
    args.tree = (trees if trees.is_dir() else args.workspace / "src/brain/behavior_trees") / "game.xml"
    args.config = args.workspace / "src/brain/config/config.yaml"
    args.domain = args.domain or 11 + secrets.randbelow(90)
    if args.btcpp_prefix and not (args.btcpp_prefix / "lib").is_dir():
        parser.error(f"--btcpp-prefix needs a lib directory: {args.btcpp_prefix}")
    return args


def main():
    args = parse_args()
    shutdown = Shutdown()

    try:
        use_python(args)
        studio_unique_leaves = None
        if args.studio_index:
            from adapters.t2.source import source_actions
            studio_unique_leaves = sorted(source_actions(args.source, args.graph, args.tree))
        else:
            validate_source(args.source, args.tree, args.graph)
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, shutdown.request)
        if args.stop_on_eof:
            def watch_owner():
                try:
                    while os.read(0, 4096):
                        pass
                finally:
                    os.kill(os.getpid(), signal.SIGTERM)

            threading.Thread(target=watch_owner, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="brain-studio-t2-") as temporary:
            directory = Path(temporary)
            capture = TeacherStream(directory, sys.stdout, studio_unique_leaves)
            try:
                offline(args, directory, capture, shutdown)
            finally:
                capture.close()
    except (Stopped, BrokenPipeError):
        return 0
    except (OSError, ValueError, ElementTree.ParseError, RuntimeErrorDetail, ImportError) as error:
        print(f"T2 runtime: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    if not __package__:
        sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    sys.exit(main())
