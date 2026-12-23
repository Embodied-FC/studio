import json
import subprocess
import sys


def rpc(request, status=0):
    result = subprocess.run([sys.executable, '-B', '-m', 'efc_lab.dsl_cli'],
                            input=json.dumps(request), text=True, capture_output=True)
    assert result.returncode == status, (result.stdout, result.stderr)
    return json.loads(result.stdout)


def test_template_edit_roundtrip():
    for task in ('t2/walk', 't2/dribble'):
        initial = rpc({'op': 'template', 'task': task})
        node = next(n for n in initial['graph']['nodes'] if 'weight' in n['params'])
        edit = dict(op='set', node=node['id'], param='weight', value=1.25)
        source = '# 球队训练 🏟️\n' + initial['source']
        changed = rpc({'op': 'edit', 'source': source, 'edits': [edit]})
        assert changed['source'].startswith('# 球队训练 🏟️\n')
        parsed = rpc({'op': 'inspect', 'source': changed['source']})
        assert parsed == changed
        updated = next(n for n in parsed['graph']['nodes'] if n['id'] == node['id'])
        assert updated['params']['weight'] == 1.25


def test_invalid_source_never_runs(tmp_path):
    sentinel = tmp_path / 'executed'
    response = rpc({'op': 'inspect', 'source': f'open({str(sentinel)!r}, "w").close()'}, 1)
    assert not response['ok'] and response['error'] and not sentinel.exists()
