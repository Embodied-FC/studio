"""Check the same isolated Booster runtime that the IDE launches."""
import json
import sys

from adapters.booster.guest import FRAMES, replay, run

baseline = replay()
observed, records = run(FRAMES)
assert baseline == observed, "Trace changed action order, command values, player state or store"
assert [(r["tick"], r["player"], r["events"][-1]["node"]) for r in records] == [
    (1, 1, "chase"), (2, 1, "kick"), (3, 1, "kick"), (4, 1, "kick"), (5, 1, "chase"),
    (6, 2, "kick"), (7, 2, "stopMissing"), (8, 2, "kick"),
]
assert observed[0][1] == [(1, "attack", False), (2, "support", False), (3, "guard:home", False)]
assert observed[5][1] == [(1, "support", False), (2, "attack", True), (3, "guard:home", False)]
commands, states, store = observed[-1]
assert store["cur_phase"].value == "stopped" and store["normal_attacker"] is None
assert states == [(n, "stopped", False) for n in (1, 2, 3)]
assert commands == [c for n in (1, 2, 3) for c in [(n, "release"), (n, "velocity", 0., 0., 0.)]]
print(f"{len(observed)} ticks; trace on/off identical for {sum(len(r[0]) for r in observed)} "
      f"commands and all role/kick states; STOP verified; {len(records)} attack calls", file=sys.stderr)
for record in records:
    print(json.dumps(record, allow_nan=False))
