"""Exercise every standard node through the same executable Python and C++17 graphs."""

import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from brain.native import compile_file


MAX = sys.float_info.max
TINY = sys.float_info.min
NONFINITE = (float("nan"), float("inf"), -float("inf"))
NODES = {
    "clamp": ("float", ("value", "lower", "upper"), [
        ((-8.0,), 0.0), ((8.0,), 1.0), ((0.25,), 0.25),
        ((8.0, 2.0, 2.0), 2.0), ((0.0, 2.0, 1.0), "lower exceeds upper"),
    ]),
    "lerp": ("float", ("start", "end", "amount"), [
        ((3.0,), 2.0), ((3.0, 1.0, 0.0), 3.0), ((3.0, 1.0, 1.0), 1.0),
        ((-MAX, MAX, 0.5), 0.0), ((MAX, MAX, 0.9), MAX), ((6.0, 2.0, 0.25), 5.0),
        ((3.0, 1.0, -0.1), "amount must be in [0, 1]"),
        ((3.0, 1.0, 1.1), "amount must be in [0, 1]"),
    ]),
    "normalize": ("float", ("value", "lower", "upper"), [
        ((0.3,), 0.3), ((3.0,), 1.0), ((-0.2,), 0.0), ((5.0, 4.0, 4.0), 0.0),
        ((1.0, -1.0, 3.0), 0.5), ((0.0, -MAX, MAX), 0.5),
        ((1.0, 2.0, 1.0), "lower exceeds upper"),
    ]),
    "distance_2d": ("float", ("x", "y", "target_x", "target_y"), [
        ((-4.0,), 4.0), ((3.0, 4.0, 6.0, 8.0), 5.0),
        ((TINY, TINY, 0.0, 0.0), math.sqrt(2.0) * TINY),
        ((1e200, 1e200, 0.0, 0.0), math.sqrt(2.0) * 1e200),
        ((MAX, MAX, 0.0, 0.0), "distance is outside the finite range"),
        ((MAX, 0.0, -MAX, 0.0), "distance is outside the finite range"),
    ]),
    "interval_elapsed": ("bool", ("now", "since", "interval"), [
        ((1.0,), True), ((0.99,), False), ((1.75, 1.5, 0.25), True),
        ((1.0, 2.0, 0.0), False), ((MAX, -MAX, MAX), True),
        ((2.0, 1.0, -0.25), "interval must be nonnegative"),
    ]),
    "response_curve": ("float", ("value", "exponent"), [
        ((0.5,), 0.25), ((-3.0,), 0.0), ((3.0,), 1.0), ((0.0, 0.0), 1.0),
        ((0.25, 0.5), 0.5), ((0.5, -1.0), "exponent must be nonnegative"),
    ]),
    "weighted_sum": ("float", ("first", "second", "first_weight", "second_weight"), [
        ((-2.0,), -2.0), ((0.0, 0.0, -1.0, 2.0), 0.0), ((2.0, 3.0, 0.5, -2.0), -5.0),
        ((MAX, -MAX, 1.0, 1.0), 0.0),
        ((MAX, MAX, 1.0, 1.0), "weighted sum is outside the finite range"),
        ((MAX, -MAX, 2.0, 2.0), "weighted sum is outside the finite range"),
    ]),
    "argmax": ("int", ("first", "second"), [
        ((0.0,), 0), ((-0.1,), 1), ((-1.0, -2.0), 0), ((-2.0, -1.0), 1),
        ((MAX, MAX), 0), ((-0.0, 0.0), 0),
    ]),
}


def cpp_number(value):
    if math.isnan(value):
        return "std::numeric_limits<double>::quiet_NaN()"
    if math.isinf(value):
        sign = "-" if value < 0 else ""
        return sign + "std::numeric_limits<double>::infinity()"
    return repr(value)


def fixture():
    source = ["import brain as br", "from brain.std import " + ", ".join(NODES), ""]
    checks = []
    for name, (dtype, fields, cases) in NODES.items():
        for suffix, count in (("default", 1), ("full", len(fields))):
            signature = ", ".join(f"input_{field}: float" for field in fields[:count])
            keywords = ", ".join(f"{field}=input_{field}" for field in reversed(fields[:count]))
            source += ["@br.decision_graph", f"def {name}_{suffix}({signature}) -> {dtype}:",
                       f"    return {name}({keywords})", ""]
        # Run negative/nonfinite input through the same imported declarations as regular calls.
        for values, expected in [*cases, *[((value,), "expected finite numbers") for value in NONFINITE]]:
            suffix = "default" if len(values) == 1 else "full"
            checks.append((f"{name}_{suffix}", values, dtype, expected))
    return "\n".join(source), checks


class StandardNative(unittest.TestCase):
    def assert_result(self, result, expected):
        if type(expected) is float:
            self.assertIs(type(result), float)
            self.assertTrue(math.isclose(result, expected, rel_tol=2e-15), (result, expected))
        else:
            self.assertIs(type(result), type(expected))
            self.assertEqual(result, expected)

    def test_python_and_cpp_standard_nodes(self):
        compiler = os.environ.get("CXX") or "c++"
        if not shutil.which(compiler):
            self.skipTest("C++ compiler not found; set CXX")
        source, checks = fixture()
        namespace = {"__name__": "standard_fixture"}
        exec(compile(source, "standard_fixture.py", "exec"), namespace)
        calls = []
        for fn, values, _, expected in checks:
            with self.subTest(mode="Python", function=fn, inputs=values):
                if isinstance(expected, str):
                    with self.assertRaises(ValueError) as failure:
                        namespace[fn](*values)
                    self.assertEqual(str(failure.exception), expected)
                else:
                    self.assert_result(namespace[fn](*values), expected)
            args = ", ".join(map(cpp_number, values))
            calls.append(f"    emit([] {{ return brain::graphs::{fn}({args}); }});")
        program = '''\
#include "standard.hpp"
#include <iomanip>
#include <iostream>
#include <limits>

template <typename Function>
void emit(Function f) {
    try {
        const auto result = f();
        std::cout << "value " << result << '\\n';
    } catch (const std::invalid_argument &error) {
        std::cout << "error " << error.what() << '\\n';
    }
}

int main() {
    std::cout << std::setprecision(std::numeric_limits<double>::max_digits10) << std::boolalpha;
''' + "\n".join(calls) + "\n}\n"
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            graph, header, main, binary = (folder / name for name in
                                           ("standard.py", "standard.hpp", "main.cpp", "policy"))
            graph.write_text(source, encoding="utf-8")
            main.write_text(program, encoding="utf-8")
            for native in (False, True):
                with self.subTest(native_contract=native):
                    compile_file(graph, header, native_contract=native)
                    build = subprocess.run([compiler, "-std=c++17", "-O2", "-Wall", "-Wextra",
                                            "-Werror", "-pedantic", str(main), "-o", str(binary)],
                                           capture_output=True, text=True, timeout=90)
                    self.assertEqual(build.returncode, 0, build.stderr)
                    result = subprocess.run([str(binary)], capture_output=True, text=True,
                                            check=True, timeout=30)
                    rows = result.stdout.splitlines()
                    self.assertEqual(len(rows), len(checks))
                    for row, (fn, values, dtype, expected) in zip(rows, checks):
                        with self.subTest(native_contract=native, function=fn, inputs=values):
                            status, _, value = row.partition(" ")
                            if isinstance(expected, str):
                                self.assertEqual(status, "error")
                                # Checked mode rejects nonfinite values at the graph entry first.
                                message = expected
                                if not native and not math.isfinite(values[0]):
                                    node = fn.removesuffix("_default")
                                    message = f"{fn}.input_{NODES[node][1][0]}"
                                self.assertEqual(value, message)
                            else:
                                self.assertEqual(status, "value")
                                if dtype == "bool":
                                    self.assertIn(value, ("true", "false"))
                                    parsed = value == "true"
                                else:
                                    parsed = float(value) if dtype == "float" else int(value)
                                self.assert_result(parsed, expected)


if __name__ == "__main__":
    unittest.main()
