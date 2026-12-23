"""Exercise the runtime input boundary with actual decorated graph functions."""

from __future__ import annotations

import unittest

import brain as br

from adapters.runtime.inputs import GraphInputError, bind_inputs, load_inputs


@br.decision_graph(params={
    "threshold": br.param(min=0, max=2, step=.25),
    "mode": br.param(choices=("walk", "hold")),
})
def decide(visible: bool, player: int, distance: float, *, threshold: float = .65, mode: str = "walk") -> str:
    return mode if visible and distance <= threshold else "hold"


@br.decision_graph
def guarded(
    known: bool, ball_x: float, ball_y: float, ball_field_x: float, ball_field_y: float, ball_range: float,
    detected: bool = False,
) -> str:
    return "chase" if known else "find"


class RuntimeInputTest(unittest.TestCase):
    def test_load_object_and_tape(self):
        self.assertEqual(load_inputs('{"distance":0.2,"visible":false}'), {"distance": .2, "visible": False})
        self.assertEqual(load_inputs('[{}, {"player":9007199254740991}]'), [{}, {"player": 2**53 - 1}])
        self.assertEqual(len(load_inputs("[" + ",".join(["{}"] * 1024) + "]")), 1024)

    def test_reject_invalid_frames_before_dispatch(self):
        for text, error in (
            ('{"visible":true,"visible":false}', "Duplicate input field"),
            ('{"distance":NaN}', "Non-finite JSON"),
            ('{"distance":1e999}', "finite number"),
            ('{"player":-9007199254740992}', "exact editor range"),
            ('{"distance":null}', "JSON boolean, number, or string"),
            ('{"distance":[]}', "JSON boolean, number, or string"),
            ('{"distance":{}}', "JSON boolean, number, or string"),
            ("[{},true]", "JSON object"),
            ("[]", "1024 input frames"),
            ("[" + ",".join(["{}"] * 1025) + "]", "1024 input frames"),
        ):
            with self.subTest(text=text[:60]), self.assertRaisesRegex(GraphInputError, error):
                load_inputs(text)

    def test_use_defaults_and_promote_integer_for_float_only(self):
        supplied = load_inputs('{"visible":true,"player":3,"distance":1,"threshold":2}')
        args = bind_inputs(decide, supplied)
        self.assertEqual(decide(**args), "walk")
        self.assertIs(type(args["player"]), int)
        self.assertIs(type(args["distance"]), float)
        self.assertIs(type(args["threshold"]), float)
        self.assertIs(type(supplied["distance"]), int)
        self.assertEqual(bind_inputs(decide, {"visible": False, "player": 3, "distance": .2})["threshold"], .65)

    def test_reject_coercion_unexpected_arguments_and_invalid_values(self):
        good = {"visible": True, "player": 3, "distance": .2}
        cases = (
            (dict(good, visible="false"), "decide.visible: Expected bool"),
            (dict(good, player=True), "decide.player: Expected int"),
            (dict(good, player=1.0), "decide.player: Expected int"),
            (dict(good, player=2**53), "exact editor range"),
            (dict(good, distance=float("inf")), "finite number"),
            (dict(good, mode="other"), "choices"),
            (dict(good, threshold=3), "bounds"),
            (dict(good, other=0), "unexpected keyword argument"),
            ({"visible": False, "distance": .2}, "missing a required argument"),
        )
        for args, error in cases:
            with self.subTest(args=args), self.assertRaisesRegex(GraphInputError, error):
                bind_inputs(decide, args)

    def test_allow_explicit_unavailable_ball_values_for_simulation(self):
        args = dict(known=False, ball_x=None, ball_y=None, ball_field_x=None, ball_field_y=None, ball_range=None)
        self.assertEqual(guarded(**bind_inputs(guarded, args, missing_ball=True)), "find")
        for kwargs, missing_ball in ((args, False), (dict(args, known=True), True),
                                     (dict(args, detected=True), True), (dict(args, known="false"), True),
                                     (dict(args, detected=None), True)):
            with self.subTest(kwargs=kwargs, missing_ball=missing_ball), self.assertRaises(GraphInputError):
                bind_inputs(guarded, kwargs, missing_ball=missing_ball)
        with self.assertRaisesRegex(GraphInputError, "player: Expected int"):
            bind_inputs(decide, {"visible": False, "distance": None, "player": None}, missing_ball=True)

    def test_reject_annotation_expression_without_calling_it(self):
        called = []

        def annotation():
            called.append(True)
            return bool

        @br.decision_graph
        def graph(value: annotation()) -> bool:
            return value

        with self.assertRaisesRegex(GraphInputError, "annotation"):
            bind_inputs(graph, {"value": True})
        self.assertEqual(called, [])


if __name__ == "__main__":
    unittest.main()
