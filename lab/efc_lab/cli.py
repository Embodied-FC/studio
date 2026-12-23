"""Command line entry point for EFC Lab."""
import argparse
import json
import time
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from subprocess import CalledProcessError

import numpy as np

from .contract import check_contract, contract, digest, package
from .dsl import default_task
from .runtime_dsl import read_run_task, resolve_task


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError('must be positive')
    return number


def parser():
    root = argparse.ArgumentParser(prog='efc')
    lab = root.add_subparsers(required=True).add_parser('lab')
    commands = lab.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export')
    export.add_argument('run', type=Path)
    export.add_argument('--name', required=True)
    export.add_argument('--output', type=Path)
    export.add_argument('--project', type=Path)
    match = commands.add_parser('match')
    match.add_argument('team', type=Path)
    match.add_argument('--seconds', type=positive, default=5)
    match.add_argument('--output', type=Path)
    match.add_argument('--record', type=Path)
    for name in ('train', 'evaluate', 'bench'):
        p = commands.add_parser(name)
        if name == 'evaluate':
            p.add_argument('run', type=Path)
            p.add_argument('--episodes', type=positive, default=20)
            p.add_argument('--target', choices=['lab','arena'], default='lab')
            p.add_argument('--scenario', choices=['walking-test'])
            p.add_argument('--seconds', type=positive, default=5)
        else:
            p.add_argument('task', metavar='TASK',
                           help='t2/walk, t2/dribble, a Python task file (.py), or a frozen task.json')
        p.add_argument('--physics', choices=['mujoco'], default='mujoco')
        p.add_argument('--num-envs', '--envs', dest='envs', type=positive, default=8)
        p.add_argument('--workers', type=positive, default=4)
        p.add_argument('--horizon', type=positive,
                       help='control steps per episode (default: 250, or the saved run horizon)')
        p.add_argument('--seed', type=int, default=100000 if name == 'evaluate' else 0)
        if name == 'train':
            p.add_argument('--compute', choices=['local','lab2','asta'], default='local')
            p.add_argument('--device', '--learner', choices=['auto','cpu','mps','cuda'], default='auto')
            p.add_argument('--steps', type=positive, default=65536, help='minimum total transitions')
            p.add_argument('--output', type=Path)
            p.add_argument('--resume', type=Path, help='previous run directory (steps are additional)')
        elif name == 'bench':
            p.add_argument('--steps', type=positive, default=100, help='timed vector steps')
    return root


def benchmark(env, steps):
    actions = np.zeros((env.num_envs, env.action_dim), dtype=np.float32)
    env.reset()
    for _ in range(5):
        env.step(actions)
    start = time.perf_counter()
    endings = Counter()
    total_reward = 0.0
    for _ in range(steps):
        _, rewards, term, trunc, infos = env.step(actions)
        total_reward += float(rewards.sum(dtype=np.float64))
        endings.update(infos[i]['reason'] for i in np.flatnonzero(term | trunc))
    elapsed = time.perf_counter() - start
    rate = steps * env.num_envs / elapsed
    return dict(seconds=elapsed, transitions_per_second=rate,
                physics_steps_per_second=rate * env.substeps, resets=endings.total(),
                mean_reward_per_transition=total_reward / (steps * env.num_envs),
                episode_endings=dict(endings))


def train_run(args, definition, env, result, *, saved=None):
    from .learner import effective_ppo_options, train
    output = args.output or Path('runs') / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    result['contract'] = contract(env, definition.task)
    if args.resume:
        check_contract(args.resume, result['contract'], saved=saved)
    ppo_options = definition.spec.algorithm.params if definition.spec is not None else None
    result['ppo'] = effective_ppo_options(env.num_envs, args.steps, ppo_options)
    result['output'] = output
    output.mkdir(parents=True, exist_ok=False)
    definition.freeze(output)
    start = time.perf_counter()
    checkpoint = train(env, args.device, args.steps, output, args.seed,
                       args.resume / 'ppo.zip' if args.resume else None, ppo_options=ppo_options)
    result.update(seconds=time.perf_counter() - start, checkpoint=checkpoint,
                  checkpoint_sha256=digest(checkpoint), learner='cpu' if args.device == 'auto' else args.device)
    (output / 'run.json').write_text(json.dumps(result, default=str, indent=2) + '\n', encoding='utf-8')
    result.pop('contract')
    return result


def run(args):
    if args.command == 'match':
        from .match import run_match
        return run_match(team=args.team, seconds=args.seconds, output=args.output, record=args.record)
    saved = None
    if args.command in ('export', 'evaluate'):
        saved = json.loads((args.run / 'run.json').read_text(encoding='utf-8'))
        definition = read_run_task(args.run, saved)
    else:
        definition = resolve_task(args.task)
        if args.command == 'train' and args.resume:
            saved = json.loads((args.resume / 'run.json').read_text(encoding='utf-8'))
            previous = read_run_task(args.resume, saved)
            previous_spec = previous.spec or default_task(previous.task)
            if definition.task != previous.task or definition.spec != previous_spec:
                raise ValueError("resume requires the same frozen task; use the original run's task.json")
            if previous.spec is not None and args.horizon is not None and args.horizon != saved.get('horizon'):
                raise ValueError('resume requires the saved task horizon')
    arena_target = args.command == 'evaluate' and args.target == 'arena'
    if args.command == 'evaluate' and args.scenario and not arena_target:
        raise ValueError('--scenario requires --target arena')
    if arena_target and (args.envs, args.workers, args.horizon or 250, args.seed, args.episodes) != (8, 4, 250, 100000, 20):
        raise ValueError('Arena runs one fixed 1v1; seed, horizon, episodes and pool flags are Lab-only')
    if args.command != 'export':
        args.horizon = args.horizon or (saved or {}).get('horizon', 250)
    if args.command == 'train' and args.compute != 'local':
        from .compute import remote_train
        return remote_train(args, definition)
    if definition.task == 't2/walk':
        from .walk import WalkEnv as Environment
    else:
        from .env import DribbleEnv as Environment
        if args.command == 'export' or arena_target:
            raise ValueError('Arena and Studio currently require a t2/walk skill')
    if args.command == 'export':
        with closing(Environment(spec=definition.spec)) as env:
            dest = package(args.run, env, args.name, args.output or args.run / args.name)
        result = {'package': dest}
        if args.project:
            from .studio import import_skill, write_team
            skill = import_skill(dest, args.project)
            result['team'] = write_team(args.project, skill)
        return result
    if arena_target:
        from .match import run_match
        with closing(Environment(spec=definition.spec)) as env:
            dest = package(args.run, env, 'WalkTest', args.run / 'arena' / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
        report = run_match(dest / 'policy.pt2', seconds=args.seconds)
        report.update(definition.metadata())
        report['scenario'] = 'walking-test'
        report['success'] = (report['forward_displacement_m'] >= 1.5 and
                             report['below_fall_threshold_ticks'] == 0 and
                             report['recovery_ticks'] == 0)
        (dest / 'evaluation.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
        return report
    env_args = (args.envs, args.workers, args.seed, args.horizon)
    with closing(Environment(*env_args, spec=definition.spec)) as env:
        result = dict(vars(args), backend=env.pool.backend, obs_dim=env.obs_dim,
                      action_dim=env.action_dim, substeps=env.substeps)
        result.update(definition.metadata())
        if args.command == 'bench':
            result.update(benchmark(env, args.steps))
        elif args.command == 'evaluate':
            from .learner import evaluate
            check_contract(args.run, contract(env, definition.task), saved=saved)
            result.update(evaluate(env, args.run / 'ppo.zip', args.episodes))
            if definition.task == 't2/walk':
                with closing(Environment(*env_args, spec=definition.spec)) as baseline:
                    result['zero_residual'] = evaluate(baseline, None, args.episodes)
        else:
            return train_run(args, definition, env, result, saved=saved)
        return result


def main():
    cli = parser()
    args = cli.parse_args()
    try:
        print(json.dumps(run(args), default=str, indent=2))
    except (ValueError, OSError, RuntimeError, CalledProcessError) as exc:
        cli.error(str(exc))


if __name__ == '__main__':
    main()
