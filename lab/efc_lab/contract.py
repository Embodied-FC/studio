"""Bind a checkpoint to a specific robot, low-level controller and task."""
import hashlib
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from .runtime_dsl import read_run_task


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def contract(env, task):
    if env.task_id != task:
        raise ValueError('task does not match the current environment')
    result = _contract(env.arena, task, env.obs_dim, env.action_dim)
    if task == 't2/walk':
        result['action']['scale'] = env.task.residual_scale
        result['skill']['command'] = list(env.task.command)
    return result


def _contract(a, task, obs_dim, action_dim):
    walk = task == 't2/walk'
    result = {
        'task': task,
        'robot': {'id': a.robot_name, 'joints': list(a.action_names), 'frame': 'world xyz, quaternion wxyz',
                  'body_mass_kg': a.model.body_mass.tolist(), 'mjcf_sha256': digest(a.model_path)},
        'observation': {'dim': obs_dim, 'history': 1, 'delay_steps': 0,
                        'encoder': 'walk_observation/v1' if walk else 'Dribble.observe/v1'},
        'action': {'dim': action_dim, 'clip': [-1, 1], 'unit': 'rad',
                   'base': 't2_walk_policy' if walk else 'default_pose', 'scale': a.action_scale},
        'control': {'period_s': a.dt, 'substeps': a.substeps, 'kp': a._kp.tolist(),
                    'kd': a._kd.tolist(), 'default_rad': a._default_joints.tolist(),
                    'joint_limits': list(zip(a._joint_low.tolist(), a._joint_high.tolist())),
                    'effort_limits': list(zip(a._ctrl_low.tolist(), a._ctrl_high.tolist())),
                    'pd_update': 'physics' if walk else 'control'},
    }
    if walk:
        from .walk import WALK_COMMAND, WALK_RESIDUAL_SCALE, _walk_policy_source
        _, weights = _walk_policy_source(a)
        result['action'].update(scale=WALK_RESIDUAL_SCALE, base_sha256=digest(weights))
        result['observation']['fields'] = ['relative_height', 'projected_gravity[3]',
            'body_velocity[3]/2', 'body_angular_velocity[3]/5', 'joint_pos[31]',
            'joint_vel[31]/10', 'command[3]', 'heading_sin_cos[2]']
        result['skill'] = {'command': list(WALK_COMMAND), 'start': 'upright',
                           'stop': 'fall or timeout', 'recovery': 'reset controller before restart'}
    return json.loads(json.dumps(result, allow_nan=False))


def check_contract(run, current, *, saved=None):
    if saved is None:
        saved = json.loads((run / 'run.json').read_text(encoding='utf-8'))
    if saved.get('contract') != current or saved.get('checkpoint_sha256') != digest(run / 'ppo.zip'):
        raise ValueError('checkpoint or task contract differs from training run')
    return saved


def package(run, env, name, destination):
    from .learner import export
    from .walk import WALK_ACTION_DIM, WALK_OBS_DIM
    if not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,63}', name):
        raise ValueError('use an ASCII skill identifier starting with a letter')
    if env.task_id != 't2/walk':
        raise ValueError('Arena and Studio currently require a t2/walk skill')
    current = contract(env, 't2/walk')
    if current != _contract(env.arena, 't2/walk', WALK_OBS_DIM, WALK_ACTION_DIM):
        raise ValueError('Arena and Studio require the standard t2/walk command and residual scale')
    saved = check_contract(run, current)
    definition = read_run_task(run, saved)
    if destination.exists():
        raise FileExistsError(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp) / 'skill'
        policy = export(run / 'ppo.zip', stage / 'policy.pt2')
        manifest = dict(saved['contract'], schema='efc.skill/v1', name=name,
            policy={'file': 'policy.pt2', 'format': 'torch.export', 'sha256': digest(policy),
                    'dtype': 'float32', 'recurrent': False},
            evaluation_recipe={'scenario': 'walking-test', 'target': 'arena', 'seconds': 5, 'minimum_forward_m': 1.5, 'allow_fall': False})
        if definition.spec is not None:
            manifest['training_task'] = {
                'name': definition.spec.name,
                'spec_sha256': saved['task_spec_sha256'],
            }
        (stage / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        stage.rename(destination)
    return destination


def validate_walk_manifest(directory, arena):
    from .walk import WALK_OBS_DIM, WALK_ACTION_DIM
    expected = _contract(arena, 't2/walk', WALK_OBS_DIM, WALK_ACTION_DIM)
    saved = json.loads((Path(directory) / 'manifest.json').read_text())
    for field, value in expected.items():
        if saved.get(field) != value:
            raise ValueError(f'incompatible walk skill: {field} differs from current Arena contract')
