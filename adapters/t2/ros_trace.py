"""Publish T2's recorded teacher telemetry to EFC Studio over local ROS 2."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import signal
import sys
from time import monotonic

from adapters.ros2 import TOPIC, TracePublisher
from adapters.t2.source import source_actions


MAX_LINE = 1024 * 1024
MAX_IDENTITIES = 65536
STATUS = ("IDLE", "RUNNING", "SUCCESS", "FAILURE", "SKIPPED")


class RuntimeNames:
    def __init__(self):
        self.names = {}
        self.uids = {}

    def observe(self, leaves):
        for leaf in leaves:
            name, uid = leaf["name"], leaf["uid"]
            if self.names.setdefault(name, uid) != uid:
                self.names[name] = None
            if self.uids.setdefault(uid, name) != name:
                self.uids[uid] = None
        if len(self.names) > MAX_IDENTITIES or len(self.uids) > MAX_IDENTITIES:
            raise ValueError("Too many runtime action identities")

    def matches(self, name, uid):
        return self.names.get(name) == uid and self.uids.get(uid) == name


def counter(value):
    return type(value) is int and 0 <= value < 2**53


def teacher_frames(stream, idle=None):
    """Yield complete native frames, or wait at a partial line while following."""
    frames = 0
    last_tick = -1
    last_player = None
    header = False
    while True:
        offset = stream.tell()
        line = stream.readline(MAX_LINE + 1)
        if len(line) > MAX_LINE:
            raise ValueError("Teacher record exceeds 1 MiB")
        if not line.endswith(b"\n"):
            if idle is None:
                raise ValueError("Teacher ended without a complete footer")
            stream.seek(offset)
            idle()
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError("Teacher record must be an object")
        kind = row.get("kind")
        if not header:
            if (kind, row.get("schema"), row.get("source")) != (
                    "header", "brain_teacher_v1", "robocup_T2_native"):
                raise ValueError("Expected a native T2 brain_teacher_v1 header")
            header = True
            continue
        if kind == "footer":
            if (not counter(row.get("frames")) or row["frames"] != frames or
                    not counter(row.get("dropped")) or row.get("write_failed") is not False):
                raise ValueError("Teacher footer reports an incomplete recording")
            if stream.read(1):
                raise ValueError("Unexpected data after teacher footer")
            return
        observation, post = row.get("observation"), row.get("post_bt")
        if not (kind == "frame" and isinstance(observation, dict) and isinstance(post, dict)):
            raise ValueError("Expected a native teacher frame")
        tick, player, leaves = row.get("tick"), observation.get("player_id"), post.get("leaves")
        if not (counter(tick) and tick > last_tick and counter(player) and
                (last_player is None or last_player == player) and
                isinstance(leaves, list) and len(leaves) <= 256):
            raise ValueError("Invalid or out-of-order native teacher frame")
        for leaf in leaves:
            if not (isinstance(leaf, dict) and isinstance(leaf.get("name"), str) and
                    0 < len(leaf["name"].encode()) <= 256 and counter(leaf.get("uid")) and
                    counter(leaf.get("status")) and leaf["status"] < len(STATUS)):
                raise ValueError(f"Invalid teacher action in tick {tick}")
        frames += 1
        last_tick, last_player = tick, player
        yield row


def to_trace(frame, graph, actions, identities):
    events = []
    for leaf in frame["post_bt"]["leaves"]:
        name, uid = leaf["name"], leaf["uid"]
        if name in actions and identities.matches(name, uid):
            events.append({"node": actions[name], "values": {
                "action": name, "uid": uid, "status": STATUS[leaf["status"]],
            }})
    if events:
        return {"graph": graph, "player": frame["observation"]["player_id"],
                "tick": frame["tick"], "events": events}
    return None


def local_ros_env(domain):
    for key in ("ROS_DISCOVERY_SERVER", "ROS_STATIC_PEERS", "CYCLONEDDS_URI", "ROS_SECURITY_ENABLE",
                "FASTRTPS_DEFAULT_PROFILES_FILE", "FASTDDS_DEFAULT_PROFILES_FILE"):
        os.environ.pop(key, None)
    os.environ.update(ROS_LOCALHOST_ONLY="1", ROS_AUTOMATIC_DISCOVERY_RANGE="LOCALHOST",
                      ROS_DOMAIN_ID=str(domain), SKIP_DEFAULT_XML="1")


def publish(stream, graph, actions, follow, domain, discovery_wait):
    identities = RuntimeNames()
    if not follow:
        for frame in teacher_frames(stream):
            identities.observe(frame["post_bt"]["leaves"])
        stream.seek(0)
    local_ros_env(domain)
    import rclpy
    from rclpy.executors import ExternalShutdownException

    sent = 0
    rclpy.init(args=[])
    try:
        node = rclpy.create_node("brain_studio_t2_trace", enable_rosout=False,
                                start_parameter_services=False)
        try:
            publisher = TracePublisher(node)

            def idle():
                if not rclpy.ok():
                    raise KeyboardInterrupt
                rclpy.spin_once(node, timeout_sec=.05)

            until = monotonic() + discovery_wait
            while not node.count_subscribers(TOPIC) and monotonic() < until:
                idle()
            if not follow and not node.count_subscribers(TOPIC):
                raise ValueError(f"No subscriber discovered on {TOPIC} in ROS_DOMAIN_ID={domain}")
            for frame in teacher_frames(stream, idle if follow else None):
                if follow:
                    identities.observe(frame["post_bt"]["leaves"])
                record = to_trace(frame, graph, actions, identities)
                if record is not None and publisher.try_publish(record):
                    sent += 1
                    idle()
            # Allow the publisher timer to flush the final enqueued tick.
            idle()
            if publisher.dropped:
                print(f"T2 ROS trace: dropped {publisher.dropped} records before publishing", file=sys.stderr)
            if not follow and not sent:
                raise ValueError("No uniquely matched actions in this recording and graph")
        finally:
            node.destroy_node()
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        rclpy.try_shutdown()
    return sent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("source", "teacher"):
        parser.add_argument(f"--{option}", type=Path, required=True)
    parser.add_argument("--entry", type=Path, required=True,
                        help="Production game.xml used to check all included actions")
    parser.add_argument("--graph", required=True)
    parser.add_argument("--follow", action="store_true", help="Read a growing teacher file until footer or signal")
    parser.add_argument("--domain", type=int, default=os.environ.get("ROS_DOMAIN_ID", "94"))
    parser.add_argument("--discovery-wait", type=float, default=5)
    args = parser.parse_args()
    if not 1 <= args.domain <= 232 or not 0 <= args.discovery_wait <= 60:
        parser.error("choose ROS domain 1..232 and discovery wait 0..60 seconds")

    def stop(_signal, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        actions = source_actions(args.source, args.graph, args.entry)
        if not actions:
            raise ValueError(f"No uniquely named source actions in {args.graph}")
        with args.teacher.open("rb") as stream:
            sent = publish(stream, args.graph, actions, args.follow, args.domain, args.discovery_wait)
        print(f"T2 traces queued: {sent}; loopback ROS domain {args.domain}", file=sys.stderr)
    except KeyboardInterrupt:
        pass
    except (ImportError, OSError, TypeError, ValueError) as error:
        print(f"T2 ROS trace: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
