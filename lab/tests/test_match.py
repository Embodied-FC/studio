import json
import os
from pathlib import Path

import pytest
import torch

from efc_lab.match import PILOT_ID, run_match


class _TestActor(torch.nn.Module):
    def forward(self, observation):
        return observation[:, :31] * 0 + 0.05


def _export_test_actor(path, input_size=77):
    actor = torch.export.export(_TestActor(), (torch.zeros(1, input_size),))
    torch.export.save(actor, path)


@pytest.fixture
def arena_root():
    root = Path(os.environ.get("EFC_ARENA_ROOT") or Path(__file__).resolve().parents[3] / "arena")
    if not (root / "workbench" / "app.py").is_file():
        pytest.skip("requires a local Arena checkout")
    return root


def test_actor_executes_in_native_arena_and_records_both_seats(tmp_path, arena_root):
    policy, output, record = (
        tmp_path / "policy.pt2", tmp_path / "report.json", tmp_path / "replay",
    )
    _export_test_actor(policy)
    result = run_match(policy, arena_root=arena_root, seconds=0.12, output=output, record=record)
    assert json.loads(output.read_text()) == result
    assert result["phase"] == "finished"
    assert result["sim_time_s"] == pytest.approx(0.12)
    assert result["evaluation_domain"] == "sim-to-sim"
    assert result["physics_timing_differs_from_lab"]
    assert result["physics_dt_s"] == pytest.approx(0.001)
    assert result["physics_substeps"] == 20
    assert result["lab_physics_reference"]["physics_dt_s"] == pytest.approx(0.002)
    assert result["lab_physics_reference"]["physics_substeps"] == 10
    assert result["actor_ticks"] == result["executed_ticks"] == 5
    assert result["opponent_ticks"] > 0
    assert (result["observation_dim"], result["action_dim"]) == (77, 31)
    assert result["max_abs_action"] == pytest.approx(0.05)
    manifest = json.loads((record / "manifest.json").read_text())
    assert manifest["frames"] == 6
    commands = [json.loads(line) for line in (record / "commands.jsonl").read_text().splitlines()]
    blue_commands = [c for c in commands if c["seat"] == "blue_1" and c["skill"] == "raw_joint"]
    assert [c["seq"] for c in blue_commands] == list(range(1, 6))
    assert all(c["issuer"] == PILOT_ID for c in blue_commands)
    assert any(c["seat"] == "red_1" and c["skill"] == "chase" for c in commands)


def test_incompatible_export_does_not_run_match(tmp_path, arena_root):
    policy = tmp_path / "wrong-observation.pt2"
    _export_test_actor(policy, input_size=67)
    output = tmp_path / "report.json"
    with pytest.raises(ValueError, match="walk actor could not run"):
        run_match(policy, arena_root=arena_root, seconds=0.12, output=output)
    assert not output.exists()
