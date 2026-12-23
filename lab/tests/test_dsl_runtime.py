from dataclasses import replace
from hashlib import sha256
import json

import numpy as np
import pytest
from stable_baselines3 import PPO

from efc_lab.cli import parser, run
from efc_lab.contract import package
from efc_lab.dsl import parse_task
from efc_lab.walk import WalkEnv


_DRIBBLE = """\
from efc_lab.dsl import task, command, observation, action, reward, termination, algorithm

TASK = task(
    't2/dribble', name='Time only',
    command=command('goal'),
    observation=observation('dribble_v1'),
    action=action('default_pose', scale=0.25),
    rewards=[reward('time_cost', weight=2.0)],
    terminations=[],
    algorithm=algorithm('ppo', learning_rate=.0012, gamma=.83, gae_lambda=.7,
                        ent_coef=.01, clip_range=.17, n_steps=4, batch_size=2),
)
"""
_WALK = """\
from efc_lab.dsl import task, command, observation, action, reward, termination, algorithm

TASK = task(
    't2/walk', name='Turn',
    command=command('velocity', forward=.4, lateral=.1, yaw_rate=.2),
    observation=observation('walk_v1'),
    action=action('walk_residual', scale=.03),
    rewards=[reward('finish', weight=6.0), reward('fall', weight=-4.0)],
    terminations=[termination('finish', x=.3), termination('fall', height_ratio=.9)],
    algorithm=algorithm('ppo'),
)
"""


def _run(*args):
    return run(parser().parse_args(['lab', *(str(arg) for arg in args)]))


def test_training_and_evaluation_use_frozen_source_and_effective_ppo(tmp_path):
    source = tmp_path / 'original.py'
    payload = b'\xef\xbb\xbf' + _DRIBBLE.replace('\n', '\r\n').encode()
    source.write_bytes(payload)

    benchmark = _run('bench', source, '--envs', 2, '--workers', 1, '--steps', 3, '--horizon', 1)
    assert benchmark['mean_reward_per_transition'] == 2.0
    assert benchmark['episode_endings'] == {'timeout': 6}

    first = tmp_path / 'first'
    _run('train', source, '--envs', 1, '--workers', 1, '--steps', 8, '--horizon', 3,
         '--output', first)
    metadata = json.loads((first / 'run.json').read_text())
    assert metadata['task'] == 't2/dribble'
    assert metadata['task_name'] == 'Time only'
    assert metadata['task_source'] == str(source)
    assert metadata['task_source_sha256'] == sha256(payload).hexdigest()
    assert metadata['task_spec_sha256'] == sha256((first / 'task.json').read_bytes()).hexdigest()
    assert (first / 'task.py').read_bytes() == payload
    assert metadata['contract']['action']['scale'] == 0.25
    model = PPO.load(first / 'ppo.zip', device='cpu')
    assert model.num_timesteps == 8
    assert (model.n_steps, model.batch_size) == (4, 2)
    assert model.lr_schedule(1) == pytest.approx(0.0012)
    assert model.gamma == pytest.approx(.83)
    assert model.gae_lambda == pytest.approx(.7)
    assert model.ent_coef == pytest.approx(.01)
    assert model.clip_range(1) == pytest.approx(.17)

    source.unlink()
    evaluated = _run('evaluate', first, '--episodes', 2, '--envs', 2, '--workers', 1)
    assert (evaluated['horizon'], evaluated['mean_reward'], evaluated['mean_episode_length']) == (3, 6, 3)

    source.write_text(_DRIBBLE.replace('weight=2.0', 'weight=3.0'))
    with pytest.raises(ValueError, match='same frozen task'):
        _run('train', source, '--resume', first)
    second = tmp_path / 'second'
    _run('train', first / 'task.json', '--resume', first, '--envs', 1, '--workers', 1,
         '--steps', 4, '--output', second)
    assert (second / 'task.py').read_bytes() == payload
    assert PPO.load(second / 'ppo.zip', device='cpu').num_timesteps == 12

    with (first / 'task.json').open('ab') as stream:
        stream.write(b'\n')
    with pytest.raises(ValueError, match='task.json does not match'):
        _run('evaluate', first, '--envs', 1, '--workers', 1)


def test_walk_recipe_controls_policy_inputs_residual_and_ordered_outcome(tmp_path):
    env = WalkEnv(spec=parse_task(_WALK))
    try:
        obs = env.reset(seed=0)
        assert obs[0, -5:-2] == pytest.approx([.4, .1, .2])
        controller = env._controllers[0]
        initial = env.arena.observe(data=env.pool.data[0])
        nominal = controller.target(initial, np.zeros(env.action_dim), env.task.command)
        controller.reset()
        shifted = controller.target(initial, np.ones(env.action_dim), env.task.command)
        np.testing.assert_allclose(shifted - nominal, .03, atol=1e-7)

        moved_and_fell = replace(initial, root_pos=np.array([.31, 0.0, 0.0]))
        outcome = env.task.evaluate(initial, moved_and_fell, np.zeros(env.action_dim))
        assert (outcome.reason, outcome.is_success, outcome.reward) == ('finish', True, 6.0)
        with pytest.raises(ValueError, match='standard t2/walk command and residual scale'):
            package(tmp_path, env, 'Turn', tmp_path / 'skill')
    finally:
        env.close()


def test_builtin_freeze_and_legacy_resume(tmp_path):
    first = tmp_path / 'builtin'
    _run('train', 'dribble', '--envs', 1, '--workers', 1, '--steps', 4, '--output', first)
    meta_path = first / 'run.json'
    metadata = json.loads(meta_path.read_text())
    assert metadata['task'] == 't2/dribble'
    assert metadata['task_name'] == 'T2 Dribble'
    assert metadata['task_source'] is None
    assert metadata['task_source_sha256'] is None
    assert metadata['task_spec_sha256'] == sha256((first / 'task.json').read_bytes()).hexdigest()
    assert not (first / 'task.py').exists()
    assert metadata['ppo'] == dict(learning_rate=.0003, gamma=.99, gae_lambda=.95,
                                   ent_coef=0.0, clip_range=.2, n_steps=4, batch_size=4)

    # Emulate a run saved before Lab started freezing the built-in defaults.
    (first / 'task.json').unlink()
    for field in ('task_name', 'task_source', 'task_source_sha256', 'task_spec_sha256', 'ppo'):
        del metadata[field]
    meta_path.write_text(json.dumps(metadata))
    assert _run('evaluate', first, '--episodes', 1, '--envs', 1, '--workers', 1,
                '--horizon', 3)['episodes'] == 1
    second = tmp_path / 'resumed'
    _run('train', 't2/dribble', '--resume', first, '--envs', 1, '--workers', 1,
         '--steps', 4, '--output', second)
    assert (second / 'task.json').is_file()
    assert PPO.load(second / 'ppo.zip', device='cpu').num_timesteps == 8
