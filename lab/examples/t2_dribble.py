"""T2 Dribble training recipe for EFC Lab."""

from efc_lab.dsl import action, algorithm, command, observation, reward, task, termination

TASK = task(
    't2/dribble',
    name='T2 Dribble',
    command=command('goal', half_length=1.5, half_width=1.2, goal_half_width=0.6, goal_height=1.0),
    observation=observation('dribble_v1'),
    action=action('default_pose', scale=0.45),
    rewards=[
        reward('ball_approach', weight=1.5, min_distance=0.32),
        reward('ball_progress', weight=3.0),
        reward('time_cost', weight=-0.005),
        reward('action_effort', weight=-0.003),
        reward('goal', weight=10.0),
        reward('out_of_bounds', weight=-6.5),
        reward('fall', weight=-5.0),
    ],
    terminations=[
        termination('goal'),
        termination('out_of_bounds'),
        termination('fall', height_ratio=0.62, min_up_z=0.5),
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
