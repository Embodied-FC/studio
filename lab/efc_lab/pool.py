"""CPU stepping for independent MuJoCo worlds sharing one read-only model."""

from __future__ import annotations

import ctypes as ct
import hashlib
import logging
import operator
import os
from pathlib import Path
import platform
import shlex
import shutil
import stat
import subprocess
import tempfile
import threading
import weakref
from functools import lru_cache

import mujoco

_LOG = logging.getLogger(__name__)
_CALLBACKS = tuple(
    getattr(mujoco, name)
    for name in dir(mujoco)
    if name.startswith(("get_mjcb_", "get_mju_user_"))
)


def _callback_installed() -> bool:
    return any(getter() is not None for getter in _CALLBACKS)


def _cache_dir() -> Path:
    # The cache holds executable code. Do not load from a shared writable path.
    directory = Path(tempfile.gettempdir()) / f"efc-lab-native-{os.getuid()}"
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise OSError(f"native cache is not private: {directory}")
    return directory


def _build_native() -> Path:
    system = platform.system()
    if system not in ("Darwin", "Linux"):
        raise RuntimeError(f"native pool is unsupported on {system}")
    compiler = shlex.split(os.environ.get("CXX", "c++"))
    if not compiler or not shutil.which(compiler[0]):
        raise RuntimeError("no C++ compiler found")
    source = Path(__file__).resolve().parent / "native" / "pool.cpp"
    include = Path(mujoco.__file__).resolve().parent / "include"
    if not (include / "mujoco" / "mujoco.h").is_file():
        raise RuntimeError("MuJoCo headers are missing")
    link = ["-dynamiclib"] if system == "Darwin" else ["-shared", "-fPIC"]
    flags = ["-std=c++17", "-O3", "-pthread", *link, "-I", str(include)]
    fingerprint = (
        system,
        platform.machine(),
        mujoco.mj_version(),
        shutil.which(compiler[0]),
        compiler,
        flags,
    )
    key = hashlib.sha256(source.read_bytes() + repr(fingerprint).encode()).hexdigest()[:24]
    cache = _cache_dir()
    library = cache / f"pool-{key}{'.dylib' if system == 'Darwin' else '.so'}"
    if library.is_file():
        return library
    with tempfile.TemporaryDirectory(dir=cache) as workdir:
        build = Path(workdir) / library.name
        result = subprocess.run(
            [*compiler, *flags, str(source), "-o", str(build)],
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if result.returncode:
            error = result.stderr.strip().splitlines()
            raise RuntimeError(error[0] if error else "native pool build failed")
        os.replace(build, library)
    return library


@lru_cache(maxsize=1)
def _load_native() -> tuple[ct.CDLL, ct.CDLL]:
    # Resolve mj_step from the loaded Python binding's dependencies so the
    # pointers always refer to objects from the same engine instance.
    engine = ct.CDLL(mujoco._functions.__file__)
    engine.mj_version.restype = ct.c_int
    if engine.mj_version() != mujoco.mj_version():
        raise RuntimeError("native pool and Python binding MuJoCo versions differ")
    library = ct.CDLL(str(_build_native()))
    library.efc_pool_create.argtypes = (
        ct.c_void_p, ct.c_void_p, ct.POINTER(ct.c_void_p), ct.c_size_t, ct.c_size_t,
    )
    library.efc_pool_create.restype = ct.c_void_p
    library.efc_pool_step.argtypes = (ct.c_void_p, ct.c_int)
    library.efc_pool_step.restype = None
    library.efc_pool_destroy.argtypes = (ct.c_void_p,)
    library.efc_pool_destroy.restype = None
    return library, engine


def _destroy(library, handle, pid, model, data):
    # The references keep the MuJoCo allocations alive through worker shutdown.
    # In a forked process the original workers no longer exist.
    if os.getpid() == pid:
        library.efc_pool_destroy(handle)


class Pool:
    """Step each world's own MjData against a shared MjModel.

    Use one worker for the serial baseline. The C++ pool uses persistent helper
    threads on supported systems and falls back to ordered Python MuJoCo calls
    when native setup is unavailable or engine callbacks are registered.
    Access or mutate the model and data only between calls to ``step``.
    """

    def __init__(self, model: mujoco.MjModel, num_envs: int, workers: int):
        num_envs = operator.index(num_envs)
        workers = operator.index(workers)
        if num_envs < 1 or workers < 1:
            raise ValueError("num_envs and workers must be positive")
        workers = min(workers, num_envs)
        self._model = model
        self._data = tuple(mujoco.MjData(model) for _ in range(num_envs))
        self._pid = os.getpid()
        self._lock = threading.RLock()
        self._stepping = False
        self._closed = False
        self._library = None
        self._handle = None
        self._finalizer = None
        self.fallback_reason: str | None = None
        if workers > 1:
            try:
                library, engine = _load_native()
                addresses = (ct.c_void_p * num_envs)(*(data._address for data in self._data))
                handle = library.efc_pool_create(
                    engine.mj_step, model._address, addresses, num_envs, workers
                )
                if not handle:
                    raise RuntimeError("native pool could not start worker threads")
                self._finalizer = weakref.finalize(
                    self, _destroy, library, handle, self._pid, model, self._data
                )
                self._library, self._handle = library, handle
            except (AttributeError, OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
                self.fallback_reason = str(error)
                _LOG.debug("Using sequential MuJoCo pool: %s", error)

    @property
    def data(self) -> list[mujoco.MjData]:
        """World data in index order. The returned list may be rearranged safely."""
        return list(self._data)

    @property
    def backend(self) -> str:
        return "cpp" if self._library is not None and not _callback_installed() else "python"

    def step(self, substeps: int) -> None:
        """Advance every world by ``substeps`` using its current controls."""
        substeps = operator.index(substeps)
        if substeps < 0 or substeps >= 2 ** (ct.sizeof(ct.c_int) * 8 - 1):
            raise ValueError("substeps must be a nonnegative C int")
        if os.getpid() != self._pid:
            raise RuntimeError("a MuJoCo pool cannot be used after fork; create a new pool")
        with self._lock:
            if self._closed:
                raise RuntimeError("the MuJoCo pool is closed")
            if self._stepping:
                raise RuntimeError("the MuJoCo pool is already stepping")
            if not substeps:
                return
            self._stepping = True
            try:
                if self.backend == "cpp":
                    self._library.efc_pool_step(self._handle, substeps)
                else:
                    for data in self._data:
                        mujoco.mj_step(self._model, data, nstep=substeps)
            finally:
                self._stepping = False

    def close(self) -> None:
        """Join the helper threads. Repeated calls are harmless."""
        if os.getpid() != self._pid:
            if self._finalizer is not None:
                self._finalizer.detach()
            self._closed = True
            return
        with self._lock:
            if self._stepping:
                raise RuntimeError("the MuJoCo pool is already stepping")
            if self._finalizer is not None:
                self._finalizer()
            self._closed = True

    def __enter__(self) -> Pool:
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.close()
