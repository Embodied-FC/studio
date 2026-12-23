"""Run one foreground training job on a prepared SSH host."""
import json
import os
from pathlib import Path
import shlex
import subprocess
from tempfile import TemporaryDirectory
from uuid import uuid4

from .contract import digest
from .runtime_dsl import SOURCE_FILE, SPEC_FILE, read_run_task


def remote_train(args, definition):
    if args.resume:
        raise ValueError('run resume directly on the training host')
    host = args.compute
    key = f'EFC_LAB_{host.upper()}_ROOT'
    root = Path(os.environ.get(key, os.environ.get('EFC_LAB_REMOTE_ROOT', '')))
    if not root.is_absolute():
        raise ValueError(f'set {key} to the absolute Lab checkout path on {host}')
    job = 'runs/' + uuid4().hex
    output = args.output or Path(job)
    if output.exists():
        raise FileExistsError(output)
    ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host]
    prefix = 'cd ' + shlex.quote(str(root)) + ' || exit; '

    def remote_command(invocation):
        return ssh + [shlex.join(['sh', '-c', prefix + invocation])]

    options = ['--output', job]
    for field in ('steps','seed','envs','workers','device','physics','horizon'):
        options.extend(['--' + field, str(getattr(args, field))])
    cmd = ['.venv/bin/python', '-I', '-m', 'efc_lab.cli', 'lab', 'train']
    payload = definition.source if definition.source is not None else definition.configuration()
    if payload is None:
        invocation = shlex.join(cmd + [definition.task, *options])
    else:
        filename = SOURCE_FILE if definition.source is not None else SPEC_FILE
        invocation = (
            'set -eu; task_dir=$(mktemp -d); trap \'rm -rf -- "$task_dir"\' EXIT; '
            f'cat > "$task_dir/{filename}"; {shlex.join(cmd)} "$task_dir/{filename}" {shlex.join(options)}'
        )
    subprocess.run(remote_command(invocation), input=payload or b'', check=True, stdout=subprocess.DEVNULL)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp) / 'run'
        stage.mkdir()
        filenames = ['run.json', 'ppo.zip', 'metrics.jsonl']
        if definition.spec is not None:
            filenames.append(SPEC_FILE)
        if definition.source is not None:
            filenames.append(SOURCE_FILE)
        for filename in filenames:
            with (stage / filename).open('wb') as stream:
                subprocess.run(remote_command(shlex.join(['cat', job + '/' + filename])),
                               stdin=subprocess.DEVNULL, stdout=stream, check=True)
        meta = json.loads((stage / 'run.json').read_text(encoding='utf-8'))
        remote = read_run_task(stage, meta)
        if (remote.task != definition.task or remote.configuration() != definition.configuration()
                or remote.source != definition.source
                or digest(stage / 'ppo.zip') != meta.get('checkpoint_sha256')):
            raise ValueError(f'inconsistent artifacts at {host}:{root / job}')
        meta.update(task_source=definition.metadata()['task_source'], compute=host,
                    output=str(output), checkpoint=str(output / 'ppo.zip'),
                    remote_run=str(root / job))
        (stage / 'run.json').write_text(json.dumps(meta, indent=2) + '\n', encoding='utf-8')
        stage.rename(output)
    meta.pop('contract')
    return meta
