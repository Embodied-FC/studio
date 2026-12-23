# EFC Studio：从运控到球队的训练指南

先选你要解决的问题，再决定训练哪一层。机器人接到正确指令却站不稳，先查 **Motion**；能走但带不住球，查 **Skill**；有合适的技能却选错动作，查 **Decision**；几个人都挤向球，查 **Team**。如果想研究从传感器直接输出关节目标，再从 **End-to-End** 的小任务起步。这五条路径可以独立试验，不需要从第一层依次训到第五层。

![分层控制中的信息流：Team 分配职责，Decision 选择技能，Skill 产生动作，Motion 执行关节控制；端到端示例从自身传感器观测直接输出关节目标](images/training-layers.svg)

| 层 | 学什么 | Studio 中从哪里开始 | 当前验收范围 |
| --- | --- | --- | --- |
| [Motion · 运控](#motion) | 在已有 T2 步态上叠加关节残差 | **打开训练中心 → 任务蓝图 → 行走（Walk）** | Lab 留出回合、Arena 固定场景、Walk 技能装队试跑 |
| [Skill · 技能](#skill) | 从机器人、球和球门状态学习控球动作 | **打开训练中心 → 任务蓝图 → 运球（Dribble）** | Lab 训练和留出回合评估 |
| [Decision · 决策](decision.md) | 从单球员快照选择传球、射门或移动 | **运行实验训练器 → 决策（Decision）** | 离线样本留出评估 |
| [Team · 团队](team.md) | 从三人队伍快照联合分配逼抢、左侧接应和右侧接应 | **运行实验训练器 → 团队（Team）** | 离线角色和目标点评估 |
| [End-to-End · 端到端](end-to-end.md) | 从 IMU 和编码器观测直接输出关节目标 | **运行实验训练器 → 端到端（End-to-end）** | T2 仿真短时平衡，无足球比赛结果 |

## 准备工作区

在 VS Code 打开并信任本地项目文件夹。球队项目从 **EFC Studio → Team Project** 工具栏打开训练中心，独立项目可从命令面板执行 **EFC Studio: 打开训练中心**。多根工作区先选中要写入产物的项目。

Motion、Dribble 和端到端示例需要 Lab 环境以及带 T2 模型和网格的 Arena 源码。Walk 还需球队提供的兼容 `t2-motion`。从 Studio 仓库根目录执行（路径替换成你的安装位置）：

```sh
cd lab
uv sync --locked --python 3.11
uv pip install -e '/path/to/robocup_T2/src/motion[virtual-prone]'  # Walk 所需
cd ..
export EFC_ARENA_ROOT=/path/to/arena
```

将 `brainStudio.skillPython` 设为 `studio/lab/.venv/bin/python` 的绝对路径，并确保启动 VS Code 的环境也能读到 `EFC_ARENA_ROOT`。同级源码布局可由 Lab 自动查找 Arena。只有 VSIX 时可把扩展内的 `out/lab` 安装到独立环境；见 [Lab 后端指南](../../lab/README.md#本机复现)。Decision 和 Team 可单独使用 Python 运行，不依赖 Arena。

## Motion

**让机器人执行速度指令。**

1. 在**任务蓝图**中点**新建任务**，选**行走 · Walk**。选择**前进位移**，查看 `forward_progress` 的权重；用**打开 Python**核对源码。在画布编辑参数后应用，或直接在编辑器保存变更。蓝图和源码共用一份 `.py` 配方。
2. 点**配置训练**，确认选中该 Python 蓝图。初次可用本机 CPU、4 个并行环境、2 个仿真线程、512 步。点**开始训练**，在运行监控查看已采样步数和已结束回合；没有回合结束时，成功率和摔倒率暂无数据。
3. 在**运行历史**选择成功的记录，先做 **Lab 评估**，用同一批留出种子比较候选和零残差基线。再做 **Arena 评估**：固定 1v1 中，默认 5 秒内向前至少 1.5 米且没有触发倒地或起身才通过。
4. 点**导出并装队**，再在**球队试跑**中启动。检查报告中的策略执行帧、前移距离和倒地信息，并查看原生回放。这里装的是当前项目中一个独立测试阵容的蓝方 1 号；它执行固定向前指令，球队上层战术没有参与。

Walk 每 20 ms 把学习到的 31 维关节残差叠加到原步态。零残差就保留原步态，因此训练回报变高不会自动说明新策略走得更稳。只改一个任务参数，保留对照，用同一批留出回合比较完成率、摔倒率和完成时间。

![EFC Studio 训练中心中的 Walk 任务蓝图：在同一张图查看观测、动作、奖励和 PPO，并定位前进位移参数](images/training-blueprint.png)

用同一份模板从 Studio 仓库根目录复现。`mktemp` 生成新的目录，避免覆盖已有运行：

```sh
run_root=$(mktemp -d)
lab/.venv/bin/python -I -m efc_lab.cli lab train lab/examples/t2_walk.py \
  --device cpu --num-envs 4 --workers 2 --steps 512 --output "$run_root/walk"
lab/.venv/bin/python -I -m efc_lab.cli lab evaluate "$run_root/walk" \
  --episodes 4 --num-envs 4 --workers 2
lab/.venv/bin/python -I -m efc_lab.cli lab evaluate "$run_root/walk" \
  --target arena --scenario walking-test
mkdir "$run_root/team"
lab/.venv/bin/python -I -m efc_lab.cli lab export "$run_root/walk" \
  --name GuideWalk --project "$run_root/team"
lab/.venv/bin/python -I -m efc_lab.cli lab match "$run_root/team/team.json" \
  --seconds 5 --output "$run_root/match.json" --record "$run_root/replay"
```

训练保留 `ppo.zip`、`run.json`、`metrics.jsonl`、冻结的 `task.py` 和解析后的 `task.json`。要续训，选中原运行的**从检查点续训**；Studio 用原快照开启新运行。若修改过配方，应作为新实验启动。当前 SSH 只在任务结束后回传结果，面板无实时曲线和取消操作。

![训练中心的真实 Walk 运行：训练配置、回报曲线、已完成回合数与运行历史](images/training-runs.png)

导出产生 `manifest.json` 与 `policy.pt2`，装队生成 `skills/`、示例 `graph/` 和测试阵容配置。如果已从命令行导出，也可用**球队技能 → 导入技能包 → 绑定蓝方 1 号**再试跑。

![在 VS Code 的球队技能面板导入 Walk、绑定蓝方 1 号并查看 Arena 试跑报告](images/training-skills.png)

要换掉球队平时使用的运控，还需要在自己的 `t2-motion` 中接入策略，并检查观测、关节顺序、限幅及复位行为。如何接入、看回放或用现成的 Walk-Starter 开始，请参考[自定义步态](gait.md)。

## Skill

**让单个动作完成任务。**

1. 从**运球 · Dribble**模板新建任务，检查靠近足球、推进足球、进球、摔倒和越界分别如何计分。终止条件按源码中的顺序判定；细节见[训练任务 DSL](dsl.md)。
2. 在**训练与评估**启动一条短运行，检查采样、日志和回合是否按预期结束。再做 **Lab 评估**。看独立回合中的进球成功率和摔倒率，不用单条训练回报替代控球效果。
3. Dribble 直接在 T2 默认姿态上生成关节目标，不复用 Walk 基础步态。当前没有 Dribble 的 Arena 评估、技能导出或装队入口。

复用上节的环境和 `run_root`：

```sh
lab/.venv/bin/python -I -m efc_lab.cli lab train lab/examples/t2_dribble.py \
  --device cpu --num-envs 4 --workers 2 --steps 512 --output "$run_root/dribble"
lab/.venv/bin/python -I -m efc_lab.cli lab evaluate "$run_root/dribble" \
  --episodes 4 --num-envs 4 --workers 2
```

## Decision、Team 与 End-to-End · 运行独立实验

在命令面板执行 **EFC Studio: 运行实验训练器**，选择一层后选**训练**，指定新输出目录（默认在 `output/experiments/` 下）；训练结束后再次运行同一命令，选**评估**并打开包含 `run.json` 的运行目录。训练器在 VS Code 任务终端执行，可查看输出或停止任务。Decision 与 Team 可通过 `brainStudio.sourcePython` 选择解释器；端到端使用 `brainStudio.skillPython`，评估前需确认信任检查点。这三类实验不进入 Walk / Dribble 的训练历史，也不会自动替换现有 Brain 蓝图、技能或球队配置。

| 指南 | 跟做时检查什么 | 什么结论仍需进一步验证 |
| --- | --- | --- |
| [Decision：学习球员选择](decision.md) | 先固定球员输入和动作定义，比较留出快照中的标签与预测，检查传球／射门／移动各自的错误。 | 在相同物理、技能、对手和起点下把输出接入比赛，再用比分、进球和回放检验决策。 |
| [Team：学习多人协作](team.md) | 检查同一帧里三个角色是否落到不同球员，目标点偏差多大。 | 离线分工误差无法回答是否能赢球。换真实对手做配对比赛，比较得失球和比分；接应与控球用于解释结果。 |
| [End-to-End：从自身观测到关节](end-to-end.md) | 在 T2 物理模型的短时平衡任务中，训练关节目标策略，用独立回合评估。 | 平衡任务不能证明能走、带球、比赛或上真机。 |

## 如何解释评估

判断比赛问题时，先查看 [Studio 调试与回放](debug.md)，固定发生失误的局面和对照配置，判断是哪一层失效。用同一局面复测修复，再加入训练未见的种子和对手。训练损失、回报与中间动作指标能帮你定位原因；比赛成效由得失球和比分检验。
