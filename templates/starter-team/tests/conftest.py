from __future__ import annotations

import os
from pathlib import Path

import pytest

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

from robocup_core.contracts import BackendKind
from robocup_core.robot.skill_registry import default_skill_registry
from robots import discover


@pytest.fixture(scope="session")
def t2_asset():
    sibling = Path(__file__).resolve().parents[2] / "arena"
    return discover(Path(os.environ.get("EFC_ARENA_DIR", sibling))).get("t2")


@pytest.fixture(scope="session")
def capability_factory(t2_asset):
    def build(*, robot_id="blue_1"):
        return t2_asset.capabilities(
            backend=BackendKind.MUJOCO,
            skills=default_skill_registry().specs(t2_asset, backend=BackendKind.MUJOCO),
            robot_id=robot_id,
        )

    return build
