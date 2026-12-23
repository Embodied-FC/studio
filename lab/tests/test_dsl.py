import json
from pathlib import Path
import runpy

import pytest

from efc_lab.dsl import DSLError, TaskSpec, default_task, edit_source, inspect_source, load_task, parse_task, template_source


EXAMPLES = Path(__file__).resolve().parents[1] / 'examples'


@pytest.mark.parametrize('kind', ['walk', 'dribble'])
def test_examples_declare_the_same_frozen_recipe_as_the_baseline(kind):
    path = EXAMPLES / f't2_{kind}.py'
    task = f't2/{kind}'
    compiled = load_task(path)
    assert compiled == default_task(task)
    assert runpy.run_path(str(path))['TASK'] == compiled
    assert path.read_text(encoding='utf-8') == template_source(task)
    assert TaskSpec.from_dict(json.loads(json.dumps(compiled.as_dict()))) == compiled
    with pytest.raises(TypeError):
        compiled.action.params['scale'] = 999


def test_parse_is_static_and_locates_semantic_errors(tmp_path):
    marker = tmp_path / 'local-side-effect'
    source = template_source('t2/walk')
    evil = f'__import__("pathlib").Path({str(marker)!r}).touch()'
    with pytest.raises(DSLError, match='numeric literal') as caught:
        parse_task(source.replace('weight=3.0', f'weight={evil}'))
    assert caught.value.range['start'] == {'line': 11, 'character': 42}
    assert not marker.exists()
    with pytest.raises(DSLError, match='one TASK'):
        parse_task(source + evil)
    assert not marker.exists()
    with pytest.raises(DSLError, match='must be a number'):
        TaskSpec.from_dict({**default_task('t2/walk').as_dict(), 'action': {'kind': 'walk_residual', 'params': {'scale': True}}})
    incomplete = default_task('t2/walk').as_dict()
    del incomplete['algorithm']['params']['gamma']
    with pytest.raises(DSLError, match='missing.*gamma'):
        TaskSpec.from_dict(incomplete)


def test_graph_positions_use_utf16_and_retains_real_dependencies():
    source = template_source('t2/walk').replace(
        "name='T2 Walk',\n    command=command('velocity', forward=0.65, lateral=0.0, yaw_rate=0.0),",
        "name='🚀 行走', command=command('velocity', forward=0.65),",
    ).replace('\n', '\r\n')
    graph = inspect_source(source)
    node = next(node for node in graph['nodes'] if node['id'] == 'command/velocity')
    line = source.splitlines()[node['range']['start']['line']]
    start = node['param_ranges']['forward']['start']['character']
    end = node['param_ranges']['forward']['end']['character']
    assert line.encode('utf-16-le')[start * 2:end * 2].decode('utf-16-le') == '0.65'
    assert graph['name'] == '🚀 行走'
    assert graph['palette'][0]['kind'] == 'upright'
    assert {'source': 'command/velocity', 'target': 'rewards/velocity_tracking'} in graph['edges']
    assert {'source': 'terminations/fall', 'target': 'rewards/fall'} in graph['edges']
    assert 'lateral' not in node['param_ranges']


def test_edits_change_only_intended_literals_nodes_and_separators():
    source = template_source('t2/walk').replace(
        'weight=3.0),', 'weight=(3.0)),  # progress'
    ).replace('variance=0.25', 'variance=0.25  # keep variance\n        ')
    edited = edit_source(source, [
        {'op': 'set', 'node': 'rewards/forward_progress', 'param': 'weight', 'value': -1.25},
        {'op': 'remove', 'node': 'rewards/action_effort'},
        {'op': 'add', 'section': 'rewards', 'kind': 'upright', 'params': {'weight': 0.5}},
        {'op': 'remove', 'node': 'terminations/finish'},
    ])
    assert edited == source.replace('weight=(3.0)', 'weight=(-1.25)').replace(
        "        reward('action_effort', weight=-0.003),\n", ''
    ).replace(
        "        reward('finish', weight=5.0),\n", "        reward('finish', weight=5.0),\n        reward('upright', weight=0.5),\n"
    ).replace("        termination('finish', x=1.5),\n", '')
    graph = inspect_source(edited)
    assert {'source': 'terminations/finish', 'target': 'rewards/finish'} not in graph['edges']
    assert {(item['section'], item['kind']) for item in graph['palette']} == {
        ('rewards', 'action_effort'), ('terminations', 'finish'),
    }


def test_can_restore_empty_sections_without_existing_factory_imports():
    source = (
        'from efc_lab.dsl import (task, command, observation, action, algorithm,)\r\n'
        'TASK = task("t2/walk", name="walk", command=command("velocity"),\r\n'
        '    observation=observation("walk_v1"), action=action("walk_residual"),\r\n'
        '    rewards=(), terminations=[ # keep this comment\r\n'
        '    ], algorithm=algorithm("ppo"))\r\n'
    )
    edited = edit_source(source, [
        {'op': 'add', 'section': 'rewards', 'kind': 'upright'},
        {'op': 'add', 'section': 'terminations', 'kind': 'fall'},
        {'op': 'set', 'node': 'command/velocity', 'param': 'lateral', 'value': -0.5},
    ])
    assert '# keep this comment\r\n' in edited
    assert '\n' not in edited.replace('\r\n', '')
    compiled = parse_task(edited)
    assert compiled.rewards[0].kind == 'upright'
    assert compiled.terminations[0].kind == 'fall'
    assert compiled.command.params['lateral'] == -0.5
    assert not parse_task(edit_source(edited, [{'op': 'remove', 'node': 'rewards/upright'}])).rewards


def test_invalid_mutations_leave_a_clear_diagnostic():
    source = template_source('t2/dribble')
    for edit, message in [
        ({'op': 'add', 'section': 'rewards', 'kind': 'goal'}, 'already exists'),
        ({'op': 'set', 'node': 'algorithm/ppo', 'param': 'batch_size', 'value': 2.5}, 'integer'),
        ({'op': 'set', 'node': 'command/goal', 'param': 'half_width', 'value': 0.2}, 'cannot exceed'),
        ({'op': 'remove', 'node': 'action/default_pose'}, 'only rewards and terminations'),
    ]:
        with pytest.raises(DSLError, match=message) as caught:
            edit_source(source, [edit])
        assert caught.value.range
