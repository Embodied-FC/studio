"""T2 Walk training recipe for EFC Lab."""

from efc_lab.dsl import action, algorithm, command, observation, reward, task, termination

TASK = task(
    't2/walk',
    name='T2 Walk',
    command=command('velocity', forward=0.65, lateral=0.0, yaw_rate=0.0),
    observation=observation('walk_v1'),
    action=action('walk_residual', scale=0.06),
    rewards=[
        reward('forward_progress', weight=3.0),
        reward('velocity_tracking', weight=0.015, variance=0.25),
        reward('action_effort', weight=-0.003),
        reward('fall', weight=-5.0),
        reward('out_of_bounds', weight=-4.0),
        reward('finish', weight=5.0),
    ],
    terminations=[
        termination('fall', height_ratio=0.62, min_up_z=0.5),
        termination('out_of_bounds', half_width=0.7, min_x=-0.4),
        termination('finish', x=1.5),
    ],
    algorithm=algorithm(
        'ppo',
        learning_rate=0.0003,
        gamma=0.99,
        gae_lambda=0.95,
        ent_coef=0.0,
        clip_range=0.2,
        n_steps=256,
        batch_size=64,
    ),
)
