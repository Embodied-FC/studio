"""Optional, observation-only ROS 2 transport for source graph traces."""

import json
import math
from queue import Empty, Full, Queue
import re

TOPIC = "/brain_studio/trace"
MAX_BYTES = 65536
DEPTH = 16
MAX_INT = 2**53 - 1


def _identifier(value):
    return isinstance(value, str) and 0 < len(value.encode()) <= 256


def _counter(value):
    return type(value) is int and 0 <= value <= MAX_INT


def _check_value(value, depth=0):
    if depth > 8:
        raise ValueError("trace value nested too deeply")
    if isinstance(value, dict):
        for key, item in value.items():
            if not _identifier(key):
                raise ValueError("invalid value key")
            _check_value(item, depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _check_value(item, depth + 1)
    elif value is None or isinstance(value, (str, bool)):
        return
    elif type(value) is int and abs(value) <= MAX_INT:
        return
    elif type(value) is float and math.isfinite(value):
        return
    else:
        raise ValueError("expected a finite JSON value")


def _validate(record):
    if not isinstance(record, dict) or record.keys() - {"graph", "player", "tick", "events", "sourceHash"}:
        raise ValueError("invalid trace object")
    player = record.get("player")
    if not (_identifier(record.get("graph")) and _counter(record.get("tick"))
            and (_identifier(player) or _counter(player))):
        raise ValueError("expected graph, player and tick")
    if "sourceHash" in record:
        digest = record["sourceHash"]
        if not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest):
            raise ValueError("invalid sourceHash")
    events = record.get("events")
    if not isinstance(events, list) or not 1 <= len(events) <= 256:
        raise ValueError("expected 1 to 256 trace events")
    for event in events:
        if not (isinstance(event, dict) and event.keys() == {"node", "values"}
                and _identifier(event["node"]) and isinstance(event["values"], dict)):
            raise ValueError("invalid node event")
        _check_value(event["values"])


def encode(record):
    """Validate and snapshot one tick, including optional source provenance."""
    _validate(record)
    text = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if len(text.encode()) > MAX_BYTES:
        raise ValueError("trace exceeds 64 KiB")
    return text


def decode(text):
    if not isinstance(text, str) or len(text) > MAX_BYTES or len(text.encode()) > MAX_BYTES:
        raise ValueError("expected a JSON string up to 64 KiB")
    try:
        record = json.loads(text)
    except RecursionError as exc:
        raise ValueError("trace nested too deeply") from exc
    encode(record)  # Also reject invalid Unicode and non-finite values.
    return record


def _qos():
    from rclpy.qos import QoSProfile, ReliabilityPolicy
    return QoSProfile(depth=DEPTH, reliability=ReliabilityPolicy.BEST_EFFORT)


class TracePublisher:
    """Call try_publish on the control thread; spin the node on an executor."""

    def __init__(self, node, topic=TOPIC):
        from rclpy.clock import Clock, ClockType
        from std_msgs.msg import String
        self._queue = Queue(maxsize=DEPTH)
        self._publisher = node.create_publisher(String, topic, _qos())
        # Keep STOP diagnostics flowing even when simulated time is paused.
        self._timer = node.create_timer(0.005, self._flush, clock=Clock(clock_type=ClockType.STEADY_TIME))
        self.dropped = 0

    def try_publish(self, record):
        try:
            self._queue.put_nowait(encode(record))
        except (Full, ValueError, TypeError):
            self.dropped += 1
            return False
        return True

    def _flush(self):
        from std_msgs.msg import String
        for _ in range(DEPTH):
            try:
                text = self._queue.get_nowait()
            except Empty:
                break
            self._publisher.publish(String(data=text))


def subscribe(node, receive, topic=TOPIC):
    """Deliver valid snapshots to receive on the caller's executor."""
    from std_msgs.msg import String

    def on_message(message):
        try:
            record = decode(message.data)
        except ValueError:
            node.get_logger().warning("Invalid EFC Studio trace", throttle_duration_sec=5.0)
            return
        receive(record)

    return node.create_subscription(String, topic, on_message, _qos())
