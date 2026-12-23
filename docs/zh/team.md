# Team：训练一个三人协同阵型

Team trainer 教一个球队模型根据球和己方三名球员的位置给出阵型。模型先预测 `press`（压迫）、`left_support`（左侧接应）、`right_support`（右侧接应）三个目标点，再一次性给三名球员分配不同的角色。它比较全部六种分配，选球员到各自目标的平方距离之和最小的一种。球员列表的输入顺序不决定角色。

这是一个监督学习的离线示例。它不计算关节动作，不在 Arena 里执行这些目标，也不包含多智能体强化学习、对手响应、角色切换迟滞或实战收益评估。扩展到比赛时，需要比赛数据和能执行目标的上层策略，并另做闭环验收。

## 先跑一次

在 Studio 源码根目录运行。仅需 Python 3.10+ 标准库，不需要 MuJoCo、运控权重或训练环境：

```sh
python3 trainers/team/train.py train --output runs/team-demo
python3 trainers/team/train.py evaluate --run runs/team-demo
python3 trainers/team/train.py predict --run runs/team-demo --input trainers/team/snapshot.json
```

`train --output` 必须是新目录，可选 `--seed` 和 `--steps`；默认随机种子为 0，做 120 次完整批次的梯度更新。`evaluate` 默认写 `evaluation.json`，成功复评会更新它；用 `--output 另一个新文件.json` 可保留另一份报告。三个命令也会把本次结果打印为 JSON。

默认训练用 240 条合成快照，评估用另一随机序列的 80 条。`mean_target_error_m` 是三个角色的目标位置与教师标签间的平均欧氏距离；`by_role_m` 可定位哪个角色学得较差。`static_baseline` 将每个角色固定在训练集的平均目标点。用两者比较目标点预测误差；离线误差不衡量传球、进球或胜率。

| 运行文件 | 用途 |
| --- | --- |
| `training.jsonl` | 冻结的训练数据，原样保留外部标签或生成的样例。 |
| `metrics.jsonl` | 随梯度更新记录的训练集位置误差。 |
| `checkpoint.json` | 带版本的模型参数，使用前可校验。 |
| `run.json` | 成功完成标记、数据与模型的 SHA-256 和训练参数。 |
| `evaluation.json` | 最近一次默认评估的留出数据指纹、逐角色误差及固定阵型对照。 |

`predict` 返回 `assignments` 数组，每项含 `player_id`、`role` 和 `target`（`x`、`y`）。要在自己的 Python 程序中复用，可从 Studio 根目录导入 `from trainers.team.train import FormationPolicy`，用 `FormationPolicy.load("runs/team-demo/checkpoint.json").predict(snapshot)` 推理。直接加载只校验模型格式与参数；若要同时核对运行指纹，用上面的 `predict --run` 命令。

## 换成自己的回放或人工数据

准备两个 UTF-8 JSONL 文件，每行一个 `episode_id`、`snapshot` 和 `targets`。同一场比赛或同一段采样轨迹的帧必须用同一个 `episode_id`，然后按比赛或轨迹整体分到训练或留出集。以下是一条完整记录：

```json
{"episode_id":"match-001","snapshot":{"ball":{"x":1.6,"y":0.2},"players":[{"id":"blue-1","x":0.8,"y":0.0},{"id":"blue-2","x":-1.6,"y":1.4},{"id":"blue-3","x":-1.7,"y":-1.3}]},"targets":{"press":{"x":1.15,"y":0.2},"left_support":{"x":-0.6,"y":1.4},"right_support":{"x":-0.6,"y":-1.2}}}
```

- `episode_id` 是最多 120 字符的非空字符串。同一文件能含多个 `episode_id`；两个文件不能有交集。
- `snapshot` 使用以己方进攻方向为 `+x`、左侧为 `+y` 的场地坐标。`ball` 是球的位置；`players` 必须正好有三名球员，各有唯一的字符串 `id` 和位置。
- `targets` 必须给出三个角色的目标点，标签可以来自教练、人工标注或规则策略。模型学习角色的目标点，角色与球员 ID 的匹配在推理时求解；当前数据格式不监督球员身份。
- 所有坐标以米为单位，要求有限且在 `[-100, 100]` 内；每个数据文件最多 8 MiB 和 8192 条记录。单次 `predict` 只需要 `snapshot` 对象，见[样例](../../trainers/team/snapshot.json)。

```sh
python3 trainers/team/train.py train --data training.jsonl --output runs/team-replay
python3 trainers/team/train.py evaluate --run runs/team-replay --data heldout.jsonl
```

外部数据训练的模型必须提供外部留出集。工具拒绝相同文件内容或有重叠 `episode_id` 的评估；不同 ID 是否确实来自独立比赛，仍由制作数据的人核实。更换队形、球场尺寸或数据分布时，要重新评估，尤其要检查目标是否在场内、能否到达以及角色切换是否稳定。
