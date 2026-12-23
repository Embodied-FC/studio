import unittest

import brain as br
from brain.source import inspect_source


class NodeRoles(unittest.TestCase):
    def test_invalid_roles_are_rejected_by_runtime_and_inspector(self):
        for role, output in [('event', 'int'), ('scorer', 'bool'), ('condition', 'float')]:
            text = f'import brain as br\n@br.node(role="{role}")\ndef f() -> {output}: pass'
            with self.assertRaises(ValueError):
                exec(text, {})
            self.assertTrue(inspect_source(text)['diagnostics'])

    def test_standard_imports_are_explicit(self):
        for line in ('from brain.std import *', 'from brain.std import clamp as f',
                     'from brain.std import typo', 'import brain.std', 'from .brain.std import clamp'):
            self.assertTrue(inspect_source(line)['diagnostics'], line)

    def test_project_commands_are_not_wire_conversions(self):
        model = inspect_source('''import brain as br
@br.node(role="command")
def clamp(value: float) -> float:
    return value
@br.decision_graph
def choose(value: float) -> float:
    return value
''')
        matches = [x for x in model['catalog'] if x['id'] == 'clamp']
        self.assertEqual([(n['provider'], n['role']) for n in matches], [('project', 'command')])
        port = model['graphs'][0]['nodes'][-1]['inputs'][-1]
        self.assertNotIn('clamp', port['insertions'])
        self.assertIn('normalize', port['insertions'])
        self.assertNotIn('standardDigest', model)
