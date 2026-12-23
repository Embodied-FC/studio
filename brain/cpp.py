"""Build or bind trusted C++ nodes for Python graphs."""

import argparse
import ctypes as ct
from hashlib import sha256
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory

from ._definitions import GENERATED, validate_role
from ._native import Library
from .source import inspect_source


INCLUDE = Path(__file__).resolve().parent / "include"


class _Roles(ct.Structure):
    _fields_ = [("count", ct.c_uint32), ("values", ct.POINTER(ct.c_char_p))]


def _roles(library):
    try:
        entry = library.handle.brain_node_roles_v1
    except AttributeError:
        return [None] * len(library.nodes)
    entry.argtypes = []
    entry.restype = ct.POINTER(_Roles)
    table = entry()
    if not table or table.contents.count != len(library.nodes) or not table.contents.values:
        raise ValueError("Invalid C++ node role table")
    roles = []
    for raw, fn in zip(table.contents.values[:table.contents.count], library.nodes.values()):
        role = raw.decode("utf-8") if raw is not None else None
        if role is not None:
            validate_role(role, fn.result)
        roles.append(role)
    return roles


def _binding(library, filename=None, digest=None):
    lines = [GENERATED, "import brain as _br"]
    if filename:
        lines.extend(["from brain.cpp import _load", "",
                      f"_lib = _load(__file__, {filename!r}, {digest!r})",
                      "__brain_binding_hash__ = _lib.binding_hash"])
    for (name, fn), role in zip(library.nodes.items(), _roles(library)):
        hints = {p.name: p.hints for p in fn.inputs if p.hints}
        signature = ", ".join(f"{p.name}: {p.dtype}" +
                              (f" = {p.default!r}" if p.default is not None else "")
                              for p in fn.inputs)
        args = ", ".join(p.name for p in fn.inputs)
        role_arg = f", role={role!r}" if role is not None else ""
        lines.extend(["", "", f"@_br.node(category={fn.category!r}, label={fn.label!r}, params={hints!r}{role_arg})",
                      f"def {name}({signature}) -> {fn.result}:",
                      f"    return _lib.nodes[{name!r}]({args})" if filename else "    ..."])
    return "\n".join(lines) + "\n"


def _load(binding, filename, digest):
    """Reject a stale bytecode cache, even on a same-second, same-length rebuild."""
    wrapper = Path(binding)
    path = wrapper.with_name(filename)
    if path.is_symlink() or sha256(path.read_bytes()).hexdigest() != digest:
        raise ImportError(f"C++ node library hash mismatch: {path.name}; rebuild the binding")
    library = Library(path.resolve())
    source = wrapper.read_bytes()
    if source != _binding(library, filename, digest).encode("utf-8"):
        raise ImportError(f"Stale or changed {wrapper.name}; rebuild and restart with a clean Python cache")
    library.binding_hash = sha256(source).digest()
    return library


def _check_destination(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError(f"Not a regular file: {path}")
    if path.exists():
        with path.open("rb") as source:
            if source.readline(128).rstrip(b"\r\n") != GENERATED.encode():
                raise ValueError(f"Refusing to overwrite a handwritten file: {path}")


def _publish(binary, target, staging):
    digest = sha256(binary.read_bytes()).hexdigest()
    destination = target.with_name(f"{target.stem}.{digest}{binary.suffix}")
    text = _binding(Library(binary), destination.name, digest)
    if len(text.encode("utf-8")) > 512 * 1024:
        raise ValueError("Generated binding exceeds the editor limit of 512 KiB")
    diagnostics = inspect_source(text)["diagnostics"]
    if diagnostics:
        raise ValueError(diagnostics[0])
    wrapper = staging / target.name
    wrapper.write_text(text, encoding="utf-8")
    _check_destination(target)
    try:
        os.link(binary, destination)
    except FileExistsError:
        if (destination.is_symlink() or not destination.is_file() or
                sha256(destination.read_bytes()).hexdigest() != digest):
            raise ValueError(f"Refusing to replace an unrelated library: {destination}") from None
    wrapper.replace(target)
    return target


def bind(library, output):
    """Publish bindings and a fingerprinted copy of a trusted shared library."""
    if sys.platform not in ("darwin", "linux"):
        raise ValueError("brain.cpp bind supports macOS and Linux")
    suffix = ".dylib" if sys.platform == "darwin" else ".so"
    library = Path(library)
    if library.suffix != suffix or library.is_symlink() or not library.is_file():
        raise ValueError(f"Expected a regular {suffix} library file: {library}")
    target = Path(output)
    module = target.stem
    if (target.suffix != ".py" or module == "_nodes" or not module.endswith("_nodes") or
            not module.isascii() or not module.isidentifier() or len(module) > 128):
        raise ValueError("Choose a short ASCII identifier ending in _nodes.py for the output")
    target = target.parent.resolve(strict=True) / target.name
    _check_destination(target)
    # Resolve loader-relative dependencies as they will be resolved after publishing.
    with (TemporaryDirectory(dir=target.parent) as staging,
          NamedTemporaryFile(dir=target.parent, prefix=".brain-native-", suffix=suffix) as binary):
        staging = Path(staging)
        with library.open("rb") as source:
            shutil.copyfileobj(source, binary)
            source_mode = os.fstat(source.fileno()).st_mode
        binary.flush()
        # Let normal file creation apply the umask without changing it process-wide.
        permissions = staging / "permissions"
        permissions.touch(mode=0o444, exist_ok=False)
        os.fchmod(binary.fileno(), source_mode & permissions.stat().st_mode & 0o444)
        return _publish(Path(binary.name), target, staging)


def stub(library, output, *, check=False):
    """Publish a portable declaration catalog, without a machine-local library path."""
    target = Path(output)
    if not target.name.endswith("_nodes.pyi") or not target.stem.isidentifier() or not target.stem.isascii():
        raise ValueError("Expected a *_nodes.pyi output")
    _check_destination(target)
    text = _binding(Library(Path(library).resolve(strict=True)))
    diagnostics = inspect_source(text)["diagnostics"]
    if diagnostics:
        raise ValueError(diagnostics[0])
    if check:
        if not target.is_file() or target.read_text(encoding="utf-8") != text:
            raise ValueError(f"Stale native signatures: regenerate {target} with brain.cpp stub")
    else:
        with TemporaryDirectory(dir=target.parent) as staging:
            staged = Path(staging) / target.name
            staged.write_text(text, encoding="utf-8")
            staged.replace(target)
    return target


def build(source):
    """Publish the binding last, so a failed rebuild leaves the previous pair usable."""
    source = Path(source)
    if source.is_symlink() or not source.is_file():
        raise ValueError(f"Expected a regular C++ source file: {source}")
    source = source.resolve(strict=True)
    module = source.stem + "_nodes"
    if not module.isascii() or not module.isidentifier() or len(module) > 128:
        raise ValueError("Choose a short ASCII identifier for the C++ source filename")
    target = source.with_name(module + ".py")
    _check_destination(target)
    if sys.platform not in ("darwin", "linux"):
        raise ValueError("brain.cpp build supports macOS and Linux with a C++17 compiler")
    suffix, flag = (".dylib", "-dynamiclib") if sys.platform == "darwin" else (".so", "-shared")
    with TemporaryDirectory(dir=source.parent) as tmp:
        binary = Path(tmp) / (module + suffix)
        subprocess.run([os.environ.get("CXX") or "c++", "-std=c++17", flag, "-fPIC",
                        "-fvisibility=hidden", "-I", str(INCLUDE), str(source), "-o", str(binary)],
                       check=True)
        return _publish(binary, target, Path(tmp))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    compile_cmd = commands.add_parser("build", help="Compile and load one trusted C++17 file")
    compile_cmd.add_argument("source", type=Path)
    bind_cmd = commands.add_parser("bind", help="Bind one prebuilt, trusted C++ node library")
    bind_cmd.add_argument("library", type=Path)
    bind_cmd.add_argument("--output", type=Path, required=True, help="Generated *_nodes.py path")
    stub_cmd = commands.add_parser("stub", help="Export portable signatures from a trusted C++ library")
    stub_cmd.add_argument("library", type=Path)
    stub_cmd.add_argument("--output", type=Path, required=True, help="Generated *_nodes.pyi path")
    stub_cmd.add_argument("--check", action="store_true")
    commands.add_parser("include", help="Print the C++ SDK include directory")
    args = parser.parse_args()
    try:
        if args.command == "include":
            print(INCLUDE)
        elif args.command == "bind":
            print(bind(args.library, args.output))
        elif args.command == "stub":
            print(stub(args.library, args.output, check=args.check))
        else:
            print(build(args.source))
    except (OSError, AttributeError, ValueError, subprocess.CalledProcessError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
