"""Single-request UTF-8 JSON bridge between Studio and the Lab source editor."""
from __future__ import annotations

import json
import sys

from .dsl import DSLError, edit_source, inspect_source, template_source

MAX_REQUEST_BYTES = 1024 * 1024


def handle(request: dict) -> dict:
    if not isinstance(request, dict):
        raise ValueError('expected a JSON object')
    op = request.get('op')
    if op == 'template':
        task = request.get('task')
        if task not in ('t2/walk', 't2/dribble'):
            raise ValueError('choose t2/walk or t2/dribble')
        source = template_source(task)
    elif op in ('inspect', 'edit'):
        source = request.get('source')
        if not isinstance(source, str):
            raise ValueError('expected Python source text')
        if op == 'edit':
            edits = request.get('edits', [request.get('edit')])
            if not isinstance(edits, list) or not 1 <= len(edits) <= 128:
                raise ValueError('expected between 1 and 128 edits')
            if not all(isinstance(edit, dict) for edit in edits):
                raise ValueError('each edit must be an object')
            source = edit_source(source, edits)
    else:
        raise ValueError('unknown operation; use template, inspect or edit')
    return {'ok': True, 'source': source, 'graph': inspect_source(source)}


def main() -> int:
    try:
        data = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(data) > MAX_REQUEST_BYTES:
            raise ValueError('Studio request exceeds 1 MiB')
        result = handle(json.loads(data.decode('utf-8')))
        encoded = json.dumps(result, ensure_ascii=False, allow_nan=False).encode('utf-8')
    except (ValueError, SyntaxError, TypeError, KeyError, OverflowError, RecursionError) as exc:
        failure = {'ok': False, 'error': str(exc)}
        if isinstance(exc, DSLError) and getattr(exc, 'range', None) is not None:
            failure['range'] = exc.range
        encoded = json.dumps(failure).encode('utf-8')
        status = 1
    else:
        status = 0
    sys.stdout.buffer.write(encoded + b'\n')
    return status


if __name__ == '__main__':
    sys.exit(main())
