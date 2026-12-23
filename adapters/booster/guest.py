"""Booster 3v3 guest: execute the project runtime with virtual sensors and a null backend."""

from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import sys
import time
from types import ModuleType


if (sys.platform != "linux" or os.getenv("BRAIN_ISOLATED_REPLAY") != "1"
        or set(os.listdir("/sys/class/net")) - {"lo"}):
    raise SystemExit("Requires an isolated Linux guest with --network none")

from adapters.booster.trace import AttackTrace


class AgentBase:
    def __init__(self, features):
        pass


class Sensors:
    def __init__(self, config):
        self.snapshot = None

    def get_snapshot(self):
        return self.snapshot


class NullBackend:
    mode = "walk"
    is_getting_up = False
    fall_down_state = "normal"

    def __init__(self, player_id, name):
        self.player_id = player_id

    def set_velocity(self, vx, vy, yaw):
        self.commands.append((self.player_id, "velocity", vx, vy, yaw))

    def kick(self, direction, power, x, y):
        self.commands.append((self.player_id, "kick", direction, power, x, y))

    def release_kick(self):
        self.commands.append((self.player_id, "release"))


def platform_module(name, **members):
    module = ModuleType(name)
    vars(module).update(members)
    sys.modules[name] = module


platform_module("booster_agent_framework", AgentBase=AgentBase, AgentFeatures=object)
platform_module("src.framework.ros_source", RosContextSource=Sensors)
platform_module("src.framework.robot_backend", RobotBackend=NullBackend)

with redirect_stdout(sys.stderr):
    from src.main import SoccerSimAgent
    from src.framework.types import BallState, GameControlState, GameState, Pose2D, RobotState, WorldSnapshot


# Distances straddle both thresholds. Switch the closest player, lose sight of
# the ball, reacquire it and pause while a kick task is still active.
FRAMES = [
    (2.25, -4., False),
    (2., -4., False),
    (2.25, -4., False),
    (2.5, -4., False),
    (2.75, -4., False),
    (2.75, 1.5, False),
    (None, 1.5, False),
    (2.75, 1.5, False),
    (2.75, 1.5, True),
]


def replay(probe=None, frames=FRAMES, live=False):
    agent = SoccerSimAgent()
    runtime = agent.runtime
    agent.init_store(runtime._store)
    results = []
    for tick, (ball_x, second_x, paused) in enumerate(frames, 1):
        now = tick / agent.config.control_hz
        commands = []
        for p in runtime._players:
            p._backend.commands = commands
        runtime._source.snapshot = WorldSnapshot(
            game=GameControlState(state=GameState.PLAYING, stopped=paused, last_seen_at=now),
            ball=BallState(ball_x, 0., now) if ball_x is not None else None,
            teammates={n: RobotState(n, Pose2D(x, 0.), now)
                       for n, x in enumerate((0., second_x, -6.), 1)},
        )
        if probe is not None:
            probe.tick = tick
        runtime._tick(now)
        states = [(p.id, p.action, p.is_kicking) for p in runtime._players]
        if live:
            while probe.records:
                record = probe.records.popleft()
                record["result"] = dict(commands=commands, players=states, paused=paused)
                print(json.dumps(record, allow_nan=False), file=sys.__stdout__, flush=True)
            time.sleep(1 / agent.config.control_hz)
        else:
            results.append((commands, states, vars(runtime._store).copy()))
    return results


def run(frames):
    source = Path("src")
    with AttackTrace(SoccerSimAgent.player_class,
                     (source / "player.py").read_bytes().decode(),
                     (source / "param.py").read_bytes().decode()) as probe:
        observed = replay(probe, frames, live=__name__ == "__main__")
    if probe.dropped:
        raise RuntimeError(f"Dropped {probe.dropped} attack calls")
    return observed, probe.records


if __name__ == "__main__":
    with redirect_stdout(sys.stderr):
        run(json.loads(sys.argv[1]) if len(sys.argv) > 1 else FRAMES)
