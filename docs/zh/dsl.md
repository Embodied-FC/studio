# Lab 训练任务 DSL

Lab 用一份 `.py` 配方声明训练任务。配方选择已有的指令、观测、动作、奖励、终止和算法节点；Lab 静态读取 Python AST，校验并填入默认值，得到版本化的 `TaskSpec`。解析、训练和蓝图编辑均不导入或执行配方。蓝图显示的是同一份源码的投影。

本文覆盖当前实现的 `schema_version: 1`。用于编排球队决策的 [Brain 源码图](brain.md) 有独立的语法、节点和运行时。安装与实际训练流程见 [Studio 训练中心](../skill-training.md) 和 [Lab 后端指南](../../lab/README.md)。

## 快速验证一份配方

将下面内容保存为 `/tmp/efc-time-only.py`。这个任务只保留每步常数奖励，便于检查声明、默认值和超时行为。

```python
"""用固定每步奖励验证训练任务 DSL。"""
from efc_lab.dsl import action, algorithm, command, observation, reward, task

TASK = task(
    't2/dribble',
    name='每步两分',
    command=command('goal'),
    observation=observation('dribble_v1'),
    action=action('default_pose'),
    rewards=[reward('time_cost', weight=2.0)],
    terminations=[],
    algorithm=algorithm('ppo', n_steps=4, batch_size=2),
)
```

在 Studio 仓库根目录执行下列命令。设置 `PYTHONPATH` 只为了找到源码，静态编译不需要 MuJoCo、PPO、Arena 或机器人权重。已安装 Lab 的 Python 可以省略此环境变量。

```sh
PYTHONPATH=lab python3 - <<'PY'
from efc_lab.dsl import TaskSpec, load_task

spec = load_task('/tmp/efc-time-only.py')
assert spec.task == 't2/dribble'
assert spec.command.params['half_length'] == 1.5
assert spec.rewards[0].params['weight'] == 2.0
assert spec.terminations == ()
assert TaskSpec.from_dict(spec.as_dict()) == spec
print('ok: t2/dribble, time_cost=2.0, no terminations')
PY
```

准备好 [Lab 运行环境](../../lab/README.md#本机复现)后，从同一个仓库根目录运行：

```sh
lab/.venv/bin/python -I -m efc_lab.cli lab bench /tmp/efc-time-only.py \
  --num-envs 2 --workers 1 --steps 3 --horizon 1
```

`mean_reward_per_transition` 应是 `2.0`，`episode_endings` 应是 `{"timeout": 6}`：两个环境各采样三次，每次一步后超时。真实任务可从 [Walk](../../lab/examples/t2_walk.py) 或 [Dribble](../../lab/examples/t2_dribble.py) 模板起步。

## 语法与类型

从 Python AST 看，模块由以下部分依次组成：

1. 可选的一条模块文档字符串。
2. 零条或多条 `from efc_lab.dsl import ...`。可导入的原名是 `task`、`command`、`observation`、`action`、`reward`、`termination`、`algorithm`。每个实际调用的名字都须显式导入，每个名字至多导入一次；可在一行或圆括号内列出多个名字。
3. 唯一的模块赋值 `TASK = task(...)`。`task` 有一个位置参数，即 `'t2/walk'` 或 `'t2/dribble'`，另有且仅有 `name`、`command`、`observation`、`action`、`rewards`、`terminations`、`algorithm` 七个具名参数，顺序不限。

| 项 | 规则 |
| --- | --- |
| `name` | Python 字符串字面量；1–100 个字符，不能为空白，且所有字符均可打印。 |
| 单节点 | `command=command(...)`、`observation=observation(...)`、`action=action(...)`、`algorithm=algorithm(...)`，每类恰好一个对应工厂调用。 |
| 节点列表 | `rewards` 为 `reward(...)` 的列表或元组；`terminations` 为 `termination(...)` 的列表或元组。允许空集合，每组语法上最多 32 项，且组内 `kind` 不得重复。单项元组须写尾逗号。 |
| 节点调用 | 以对应工厂的名字直接调用。恰好一个位置参数，为区分大小写的 `kind` 字符串字面量；其余参数须按目录给出显式关键字，每个名字至多出现一次。 |
| 节点参数 | 只接受 `int` 或 `float` 字面量，可有一层 `+` 或 `-`。浮点参数接受整数字面量并转换成 `float`；整数参数要求 `int`，例如 `4`，`4.0` 不合法。`True`、`None`、字符串、复数和非有限浮点值都不合法。所有值受目录中闭区间限制。 |
| 默认值 | 已声明节点中省略的参数由目录填充。节点列表只包含源码显式写出的节点；`[]` 不会补入模板里的节点。 |

可用普通 Python 注释、换行、括号、尾逗号和字面量写法，例如 `-0.25`、`1e-3`。源码上限为 256 KiB，文件入口读取 UTF-8 并接受 UTF-8 BOM。不支持导入别名、通配或相对导入、变量引用、用户函数、算术表达式、插值字符串、推导式、`*args` 或 `**kwargs`。不能用配方定义新的运行时节点；扩展目录还需要实现对应运行规则。

## 节点目录

以下参数用 `默认值 [最小值, 最大值]` 表示；`π` 是 `math.pi`。所有奖励节点都有 `weight`，区间为 `[-1e6, 1e6]`。表中的奖励、终止顺序，也是内置模板的声明顺序；两个任务的 `upright` 均可选，模板默认不加入它。

### Walk：`t2/walk`

| 分区和 `kind` | 参数 | 作用 |
| --- | --- | --- |
| `command/velocity` | `forward`: 0.65 [-1.5, 3]；`lateral`: 0 [-1, 1]；`yaw_rate`: 0 [-2, 2] | 机体坐标系的前向、侧向速度 (m/s) 和偏航角速度 (rad/s)。已安装基础步态的可用指令范围还会在环境初始化时检查。 |
| `observation/walk_v1` | 无 | 固定 77 维：相对高度、投影重力、机体线速度与角速度、关节角与速度、速度指令和世界航向的正弦与余弦。 |
| `action/walk_residual` | `scale`: 0.06 [1e-6, π] | 把裁剪到 `[-1, 1]` 的 31 维策略动作乘以 `scale`（rad），叠加到基础步态的关节目标。零动作保留基础步态。 |

| 奖励 `kind` | 默认 `weight` | 每步未加权值或附加参数 |
| --- | ---: | --- |
| `forward_progress` | 3.0 | 机器人世界坐标 `x` 的增量 (m)，后退时为负。 |
| `velocity_tracking` | 0.015 | `exp(-e / variance)`，`e` 为机体系平面速度与指令的平方误差之和；`variance`: 0.25 [1e-6, 100]。 |
| `action_effort` | -0.003 | 裁剪后归一化动作的均方。 |
| `fall` | -5.0 | 本步选中的终止原因是 `fall` 时取 1，否则取 0。 |
| `out_of_bounds` | -4.0 | 本步选中的终止原因是 `out_of_bounds` 时取 1，否则取 0。 |
| `finish` | 5.0 | 本步选中的终止原因是 `finish` 时取 1，否则取 0。 |
| `upright`（可选） | 0.01 | 躯干向上方向在世界 `z` 轴的分量。 |

| 终止 `kind` | 参数 | 何时命中 |
| --- | --- | --- |
| `fall` | `height_ratio`: 0.62 [0.01, 1]；`min_up_z`: 0.5 [-1, 1] | 基座高度低于 `height_ratio × 站立高度`，或躯干向上的 `z` 分量低于 `min_up_z`。 |
| `out_of_bounds` | `half_width`: 0.7 [0.01, 100]；`min_x`: -0.4 [-100, 100] | 机器人 `abs(y) > half_width` 或 `x < min_x`，单位为 m。 |
| `finish` | `x`: 1.5 [0.01, 100] | 机器人世界 `x` 达到阈值 (m)，记为成功。 |

### Dribble：`t2/dribble`

| 分区和 `kind` | 参数 | 作用 |
| --- | --- | --- |
| `command/goal` | `half_length`: 1.5 [0.1, 100]；`half_width`: 1.2 [0.1, 100]；`goal_half_width`: 0.6 [0.05, 100]；`goal_height`: 1.0 [0.05, 10] | 场地判定矩形和正 `x` 侧球门，单位为 m。`goal_half_width` 不得大于 `half_width`。 |
| `observation/dribble_v1` | 无 | 固定布局：相对高度、基座四元数与速度、关节角与速度、球相对位置与速度、平面球门相对位置、触球标志。 |
| `action/default_pose` | `scale`: 0.45 [1e-6, π] | 把裁剪后的归一化动作乘以 `scale`（rad），叠加到 T2 默认关节姿态，无基础步态。 |

| 奖励 `kind` | 默认 `weight` | 每步未加权值或附加参数 |
| --- | ---: | --- |
| `ball_approach` | 1.5 | 球与机器人平面距离的减少量 (m)，前后距离分别用 `min_distance` 作下限；`min_distance`: 0.32 [0, 10]。 |
| `ball_progress` | 3.0 | 球到目标的平面距离减少量 (m)。纵向差取 `max(0, half_length + 球半径 - 球 x)`，横向差取球 `y`，两者合成距离。 |
| `time_cost` | -0.005 | 每步取 1。 |
| `action_effort` | -0.003 | 裁剪后归一化动作的均方。 |
| `goal` | 10.0 | 本步选中的终止原因是 `goal` 时取 1，否则取 0。 |
| `out_of_bounds` | -6.5 | 本步选中的终止原因是 `out_of_bounds` 时取 1，否则取 0。 |
| `fall` | -5.0 | 本步选中的终止原因是 `fall` 时取 1，否则取 0。 |
| `upright`（可选） | 0.01 | 躯干向上方向在世界 `z` 轴的分量。 |

| 终止 `kind` | 参数 | 何时命中 |
| --- | --- | --- |
| `goal` | 无 | 球心从 `x <= half_length + 球半径` 越过该平面；按前后两帧插值得到越线点，要求 `abs(y) + 球半径 <= goal_half_width` 且 `z + 球半径 <= goal_height`。记为成功。 |
| `out_of_bounds` | 无 | 机器人基座越过场地边界，或球心越过计入球半径后的场地边界。 |
| `fall` | `height_ratio`: 0.62 [0.01, 1]；`min_up_z`: 0.5 [-1, 1] | 与 Walk 同条件。 |

### 共同算法：`algorithm/ppo`

使用 Lab 封装的 Stable Baselines3 PPO 和 `MlpPolicy`。仅公开这些字段：

| 参数 | 类型 | 默认值 | 范围 |
| --- | --- | ---: | --- |
| `learning_rate` | 数值 | 0.0003 | [1e-8, 1] |
| `gamma` | 数值 | 0.99 | [0, 1] |
| `gae_lambda` | 数值 | 0.95 | [0, 1] |
| `ent_coef` | 数值 | 0 | [0, 10] |
| `clip_range` | 数值 | 0.2 | [1e-6, 1] |
| `n_steps` | 整数 | 256 | [2, 65536] |
| `batch_size` | 整数 | 64 | [2, 65536] |

`n_steps` 是每环境的 rollout 长度上限；训练用 `min(配置的 n_steps, max(2, ceil(请求步数 / 环境数)))`。缓冲区大小为实际 `n_steps × 环境数`。Lab 优先选不超过配置值的最大整除批大小（至少为 2）；如果不存在，配置值为 64 时回退为整缓冲区，否则用配置值和缓冲区大小的较小者。运行的实际设置见 `run.json` 中的 `ppo`。

## 每步语义与运行快照

1. 环境执行动作并取得新状态，按 `terminations` 的源码顺序检查终止条件。第一个命中决定唯一的 `reason`；全部未命中则为 `running`。例如 Dribble 模板先判进球，再判越界；反过来时，两个条件同时成立的那步会记为越界。
2. 环境顺序累加 `Σ(weight × 当步特征)`。事件奖励只对被选中的同名终止生效；保留奖励却删掉同名终止时，该奖励始终是 0。`finish` 与 `goal` 是成功，其他原因不是。
3. 若无 DSL 终止且达到运行参数 `--horizon`（默认 250），环境把该步记作 `timeout` 截断；超时不是可声明的终止节点。已结束的环境自动重置，并在 `terminal_observation` 保留重置前的观测。

训练、基准接受 `t2/walk` 或 `walk`、`t2/dribble` 或 `dribble`、配方 `.py`，或冻结的 `.json`。`TaskSpec.as_dict()` 的顶层是 `schema_version`、`task`（任务 ID）、`name` 及六个分区字段。单个节点为 `{"kind": "...", "params": {...}}`，两个多节点分区写数组，保留源码顺序。`TaskSpec.from_dict()` 严格要求完整字段，冻结文件缺参数时不再从当前目录补默认值。

训练写入 `task.json`；输入为 `.py` 时也把原始字节保存为 `task.py`。`run.json` 记录任务名称、源路径（若有）与快照的 SHA-256。评估和导出读取并核验运行目录的快照，因此修改原配方不会改变旧实验。续训要求同一解析后配方；有快照的运行还要求同一 `horizon`。可以把原运行的 `task.json` 传给续训命令。

语言校验成功只说明配方可以解析并匹配节点目录。训练还需要实际环境满足指令与控制契约。部署到 Arena / Studio 技能包仅支持契约兼容的 Walk：指令为 `(0.65, 0.0, 0.0)`，残差尺度为 `0.06`，且需通过观测、关节及模型等契约检查。Dribble 可训练并在 Lab 内评估，当前不能导出为比赛技能。

## 源码蓝图与诊断

`inspect_source(text)` 返回 `task`、`name`、`nodes`、`edges` 和 `palette`。节点 ID 为 `分区/kind`，例如 `rewards/time_cost`。节点包含默认值填充后的 `params`，并为源码中显式写出的参数返回 `param_ranges`。位置为从零开始的行号和 UTF-16 列号，对应 VS Code。依赖边由任务及已存在的节点推导，源码没有自定义连线语法。

Studio 使用 `python -m efc_lab.dsl_cli`，从标准输入读取一条 UTF-8 JSON 请求（最大 1 MiB），输出一行 JSON：

| 请求 `op` | 参数 | 行为 |
| --- | --- | --- |
| `template` | `task` | 生成内置任务模板及其投影。 |
| `inspect` | `source` | 校验并投影当前源码。 |
| `edit` | `source` 和 `edits`，或单个 `edit` | 先校验旧配方，再按输入顺序处理 edits，最后校验并投影结果。一次最多 64 项有效操作。 |

编辑操作形如 `{"op":"set","node":"rewards/time_cost","param":"weight","value":3.0}`、`{"op":"add","section":"rewards","kind":"upright","params":{"weight":0.02}}` 或 `{"op":"remove","node":"rewards/time_cost"}`。`set` 替换字面量或使默认值显式出现；`add` 和 `remove` 只适用于奖励、终止列表；新增项追加到末尾。编辑尽量只改必要的文本切片，成功时返回 `{"ok":true,"source":...,"graph":...}`，由调用方决定是否写回。非法操作不返回可保存的新源码。

失败返回 `{"ok":false,"error":...}`，能定位时还会给出 `range`。Python API 则抛出 `DSLError`。下列改动可在快速验证配方中逐个复现（最后一项需同时显式导入 `termination`）：

| 改动 | 诊断或结果 |
| --- | --- |
| 把 `weight=2.0` 改成 `weight=1+1` | `expected a numeric literal`：表达式不会被求值。 |
| 把 `n_steps=4` 改成 `n_steps=4.0` | `ppo.n_steps must be an integer`。 |
| 改成 `command('goal', half_width=0.2)` | `goal.goal_half_width cannot exceed half_width`：默认半球门宽仍是 `0.6`。 |
| 在同一列表再加一个 `reward('time_cost')` | `duplicate rewards kind 'time_cost'`。 |
| 写 `terminations=[termination('finish')]` | `unsupported terminations kind 'finish' for t2/dribble`。 |
| 在赋值后追加 `print(TASK)` | `only one TASK = task(...) declaration is allowed`；追加的语句不会运行。 |

实现入口：[语法与节点目录](../../lab/efc_lab/dsl.py)、[蓝图协议](../../lab/efc_lab/dsl_cli.py)、[快照与计分](../../lab/efc_lab/runtime_dsl.py)。回归见 [解析与编辑](../../lab/tests/test_dsl.py)、[蓝图协议](../../lab/tests/test_dsl_cli.py)和[仿真运行](../../lab/tests/test_dsl_runtime.py)。
