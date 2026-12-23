import gzip
import json
import runpy
from pathlib import Path

import numpy as np
import pytest

probe = runpy.run_path(str(Path(__file__).parents[1] / "scripts/learn_next_touch.py"))
teams = {"a": 1, "b": 2}


def recording():
    return [{"ball": [i/10, 0], "generation": 1, "t": i/10,
             "players": {name: {"pose": [x, 0, 0], "upright": True, "can_act": True}
                         for name, x in (("a", 0), ("b", 2))}} for i in range(31)]


def test_windows_are_open_on_left_and_censored_at_restart_and_end():
    frames = recording()
    events = [{"kind": "touch", "seat": "a", "t": 0},
              {"kind": "touch", "seat": "b", "t": 1},
              {"kind": "referee", "t": 1.5},
              {"kind": "touch", "seat": "a", "t": 1.6}]
    rows, distances = probe["examples"](frames, teams, events)
    assert distances == [1.]
    assert rows[0][3] == 2
    assert [r[0] for r in rows] == [*range(5), *range(15, 21)]
    assert rows[5][2][0][-1] == 0  # no ball velocity across placement
    assert rows[-1][3] == 0
    frames[10]["generation"] = 2
    assert probe["examples"](frames, teams, events)[0][0][0] != 0


def test_features_ignore_future_and_model_swaps_colors_without_refitting():
    pytest.importorskip("torch")
    frames = recording()
    events = [{"kind": "touch", "seat": "a", "t": .5},
              {"kind": "touch", "seat": "b", "t": 2}]
    rows, _ = probe["examples"](frames, teams, events)
    frames[1]["ball"] = [5, 5]
    changed, _ = probe["examples"](frames, teams, events)
    assert changed[0][2] == rows[0][2]
    swap = (0, 0, rows[0][2][::-1], 2, None)
    p, model = probe["fit"](rows, [rows[0], swap])
    np.testing.assert_allclose(p[0], p[1, [0, 2, 1]])
    np.testing.assert_allclose(p.sum(axis=1), 1)
    np.testing.assert_allclose(model["mean"], np.mean([r[2] for r in rows], axis=(0, 1)), atol=1e-12)


def test_held_out_recording_cannot_be_a_training_copy(tmp_path):
    replay = tmp_path / "replay"
    replay.mkdir()
    data = {"frames": recording(), "teams": teams, "field": {"type": "2025_5v5"}}
    (replay / "analysis.json.gz").write_bytes(gzip.compress(json.dumps(data).encode()))
    (tmp_path / "actions.jsonl").write_text("")
    with pytest.raises(ValueError, match="already used"):
        probe["run"]([tmp_path], tmp_path)
