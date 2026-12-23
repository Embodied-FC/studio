"""Record traces without importing or executing the observed strategy."""

import argparse
import sys
from time import monotonic

from . import encode, subscribe


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["record"])
    parser.add_argument("file", help="new JSONL path, or - for stdout")
    parser.add_argument("--count", type=int, default=0, help="stop after N valid records")
    parser.add_argument("--timeout", type=float, default=0, help="stop after N seconds")
    parser.add_argument("--graph", help="only forward this graph")
    args = parser.parse_args()
    if args.count < 0 or args.timeout < 0:
        parser.error("limits cannot be negative")
    try:
        import rclpy
        from rclpy.executors import ExternalShutdownException
    except ImportError:
        parser.error("activate a ROS 2 environment with rclpy and std_msgs")

    count = 0

    def write(record):
        nonlocal count
        if args.graph and record["graph"] != args.graph:
            return
        if not args.count or count < args.count:
            print(encode(record), file=output, flush=True)
            count += 1

    rclpy.init(args=[])
    node = rclpy.create_node("brain_trace_recorder")
    try:
        subscribe(node, write)
        output = sys.stdout if args.file == "-" else open(args.file, "x", encoding="utf-8")
        try:
            deadline = monotonic() + args.timeout
            while rclpy.ok() and (not args.count or count < args.count):
                if args.timeout and monotonic() >= deadline:
                    break
                rclpy.spin_once(node, timeout_sec=0.1)
        finally:
            if output is not sys.stdout:
                output.close()
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    except OSError as exc:
        parser.error(str(exc))
    finally:
        node.destroy_node()
        rclpy.try_shutdown()
    return int(count < args.count)


if __name__ == "__main__":
    sys.exit(main())
