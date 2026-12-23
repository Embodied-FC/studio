# Run a T2 source tree

`adapters/t2/runtime.py` replays input through RoboCup T2's production `MainTree` from the
selected workspace's `src/brain/src/behaviortree/game.xml`. The XML you open must
define the selected `BehaviorTree` and be loaded by that entry point. Save edits
before running. The built Brain must be current enough to provide the C++ leaves
and blackboard keys used by the source; rerun after editing the XML and rebuild
when changing native code or the parameter schema.

For workspaces with `src/brain/cmake/policy_graphs.cmake`, rebuild after changing a graph in
`src/brain/src/graph/`, a node declaration it imports from `src/brain/src/node/`,
the native implementation, or the SDK compiler. Both native launch paths check the exact
set of linked fingerprints, including graphs with no node imports. Session lookup
includes all policy sources and their imported declarations. A matching XML alone
cannot select an old match process. These checks do not authenticate imported teacher
traces. Older T2 layouts remain supported. See [native policy graphs](native-graphs.md).

For Offline, `--workspace` is the editable T2 checkout and `--native` is the
built ROS workspace with `brain_replay`. The adapter discovers Conda Python from the build's recorded ROS
underlay when possible; `--python` or `BRAIN_T2_PYTHON` selects it explicitly.
Use `--btcpp-prefix` or `T2_BRAIN_BTCPP_PREFIX` when the matching BehaviorTree.CPP
installation has moved since the build.

## RoboVerse

Open a BehaviorTree XML from the T2 workspace and select **RoboVerse**.
**Deploy and Debug** uses `hardware_endpoints.json` from a running local
simulator session. Select the trace seat, then build the current Git commit,
use a built Brain application directory (with the native and integration
overlays), or install a RoboVerse combo archive. Building uses the pinned 0.9.1 SDK and the local arm64 robot
image. Commit Brain source and XML before building. Studio stops the fleet it
started when the session ends. Open **EFC Studio · RoboVerse** in VS Code's
Output panel to see build and deployment logs.

**Attach** takes a running fleet directory with tracing enabled for the selected
seat. Detaching leaves those containers running. Native tree node highlights
require matching saved XML and active build fingerprints.

For a T2 Python policy blueprint, RoboVerse can display branch choices recorded
by the compiled Brain. This requires an app built with the instrumented SDK.
Studio looks for a sibling `trace-sdk` checkout, or uses
`brainStudio.roboverseTraceSdkRoot` when configured. The build SDK remains
separately configurable with `brainStudio.roboverseSdkRoot`.

With the simulator's truth server enabled, Studio reads the adjacent private
`spectator.json` during deployment, or you can select it independently when
attaching. The debugger labels this live match view separately from the robot's
observation and graph trace. The endpoint is never passed to a robot container.

For native T2 simulation, migrate from the retired local Pilot command
(`adapters/t2/runtime.py --simulator ... --url ...`) to **RoboVerse** deployment or attachment.
Use **Offline** for standalone Python graphs.

## Offline

```sh
python3 -B -u adapters/t2/runtime.py \
  --workspace "$T2" --native "$T2_BUILD" \
  --source "$T2/src/brain/src/behaviortree/subtrees/subtree_striker_play.xml" \
  --graph StrikerPlay --tape "$RAW_T2_TAPE"
```

Use a raw `tools/brain_shadow` input tape with `ns` and ordered `events`.
The input ABI must match the native build. The default seat is striker, player
2; use `--role`, `--player`, `--params-file` and `--vision-config` as needed to
match the recording's setup. Offline uses normal localization by default; use
`--ground-truth` when the tape was recorded with simulator truth odometry and
you need to reproduce that setup. ROS publishes and team packets are captured
by the native replay harness before transport.

## Debug stream and shutdown

Stdout carries original `brain_teacher_v1` header, frame and footer records.
With `--studio-index`, the adapter adds `studioUniqueLeaves` to the header:
only registered leaf names from the selected graph that occur once across
`game.xml` and all its includes. Frames and the footer are unchanged.
Diagnostics go to stderr. Frames contain sampled native ticks with leaf names,
BT status and runtime UID plus the observation and submitted commands; the
production recorder samples every tenth tick and records additional decision
events. It does not report skipped leaves or every tick. The UID is local to the
loaded tree and cannot be assumed stable after editing the XML.

Stop an offline replay with `SIGTERM` or pass `--stop-on-eof` when the launcher owns
an open stdin pipe. The adapter shuts down its native process groups. A replay crash
returns a nonzero exit with diagnostics and can leave the stream without a footer.

## Forward teacher telemetry to ROS 2

T2 does not publish `/brain_studio/trace` itself. With ROS 2 Python available,
start the EFC Studio ROS 2 recorder in the same local domain, then replay a
complete native teacher file:

```sh
ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=94 python3 -B -m adapters.ros2 record - --graph StrikerPlay
python3 -B -m adapters.t2.ros_trace \
  --source "$T2/src/brain/src/behaviortree/subtrees/subtree_striker_play.xml" \
  --entry "$T2/src/brain/src/behaviortree/game.xml" \
  --graph StrikerPlay --teacher "$TEACHER_JSONL" --domain 94
```

Add `--follow` to read an existing, growing native teacher file. The publisher
stays on loopback and sends only trace events. It matches sampled native actions
to unique XML leaf addresses across `game.xml` and its includes. Replay checks
runtime name/UID ambiguity across the whole file; follow can only reject
ambiguity as it is observed. No `sourceHash` is emitted because the teacher
file does not attest the editing source revision. See [robot safety](robot-safety.md).
