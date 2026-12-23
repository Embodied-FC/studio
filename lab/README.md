# EFC Studio · Lab 训练后端

唯一图形入口是 [Studio 训练中心](../docs/skill-training.md)。本目录提供本机和无头服务器共用的 Python 实现，不另建前端。

用 Arena 的 MuJoCo 场景训练 T2，在 Studio 绑定技能，再到 Arena 比赛。首版 `t2/walk` 学习对现有 T2 行走策略的关节修正。`t2/dribble` 是独立的裸关节足球任务，只支持训练、Lab 评估和基准。

## 本机复现

装有 Studio CLI 时可运行 `efc lab ...`。也可直接使用 `.venv/bin/python -I -m efc_lab.cli lab ...`，参数相同。VS Code 的 `brainStudio.skillPython` 可指定以下环境中 Python 的绝对路径。只安装了 VSIX 时，扩展安装目录的 `out/lab` 也包含可安装的后端：在独立环境中运行 `uv pip install /绝对路径/out/lab`，设置 `EFC_ARENA_ROOT`，并按任务安装外部运控。

将 `studio`、`arena` 源码放在同一父目录，并按 Arena 主机安装指南准备 T2 模型和网格。行走训练和小场对手还需要在 Lab 环境安装球队提供的兼容 `t2-motion` 和匹配权重（例如 `uv pip install -e /path/to/robocup_T2/src/motion[virtual-prone]`）。非同级或 wheel 安装需设置 `EFC_ARENA_ROOT` 为 Arena 源码绝对路径。需要 Python 3.11+、uv；建议有 C++17 编译器。

```sh
cd studio/lab
uv sync --locked --python 3.11
uv pip install -e '/path/to/robocup_T2/src/motion[virtual-prone]'
source .venv/bin/activate
efc lab bench t2/walk --num-envs 64 --workers 8
efc lab train t2/walk --physics mujoco --device cpu --num-envs 4 --workers 2 --steps 512 --output runs/walk-01
efc lab evaluate runs/walk-01 --episodes 20
efc lab evaluate runs/walk-01 --target arena --scenario walking-test
mkdir -p runs/my-team
efc lab export runs/walk-01 --name PowerWalk --project runs/my-team
efc lab match runs/my-team/team.json --seconds 5 --output runs/result.json --record runs/replay
python -m pytest -q
```

`--output` 指定新目录。`--steps` 是最少采样数，PPO 按完整 rollout 向上取整。`--device auto` 选 CPU，`--device cuda` 或 `mps` 指定学习器；物理始终在 CPU。`--resume runs/walk-01` 从已保存的网络和优化器续训，环境重新初始化。仅加载可信来源的 checkpoint 和技能包。

## 用 Python 定义任务

从 [Walk](examples/t2_walk.py) 或 [Dribble](examples/t2_dribble.py) 复制一份，改完直接交给 CLI：

```bash
cp examples/t2_walk.py my_walk.py
efc lab bench my_walk.py --num-envs 4 --workers 2
efc lab train my_walk.py --device cpu --num-envs 4 --workers 2 --steps 1024 --output runs/my-walk
efc lab evaluate runs/my-walk --episodes 4
```

例如把 `reward('forward_progress', weight=3.0)` 改为 `weight=6.0`，同一帧向前移动 1 cm 的奖励就从 0.03 变为 0.06，其他项不变。每步累加各项加权奖励；多个终止条件同时满足时，源码列表中排在前面的条件决定结果。提高权重后不能直接用总回报判断步态优劣，应比较相同场景中的用时、跌倒率和成功率。

Lab 静态解析 `TASK = task(...)`，只接受指定构造器、列表和字面量，不能嵌入任意 Python 逻辑。观测布局受任务约束。运行目录的 `task.py` 保存输入源码，`task.json` 保存解析结果，`run.json` 记录两者的 SHA-256。后续评估使用训练时的快照；继续改原文件不影响旧实验。只有与 Studio 控制契约兼容的 Walk 才可装队。

## Studio 使用

从 Studio → Team Project → 训练中心打开当前 `efc.yaml` 对应的球队。运行记录和 checkpoint 按项目存放；本机训练在 `metrics.jsonl` 记录采样与最近 100 个已结束回合的统计，面板支持取消与评估。运控及权重由球队提供。

导出时省略 `--project` 可只生成技能目录。安装配套 Studio VSIX，将 `brainStudio.skillPython` 指向 Lab 虚拟环境 Python。在「训练中心 → 球队技能」导入包含 `manifest.json` 和 `policy.pt2` 的目录，选择「绑定蓝方 1 号」生成 `team.json`，再选「选择配置并试跑」。也可以在训练完成后使用「导出并装队」完成导出和绑定。比赛执行所绑定的技能；独立的 `graph/` 示例用于检查技能输入和输出。

Arena Academy 从这个环境调用 `efc_lab.academy`，需要同级 `Walk-Starter` 课程项目。训练和评估结果写入课程项目的 `runs/academy/`；采用技能会在当次运行下发布独立的球队目录，用于试赛。采用操作中断可以重试，课程模板的球队绑定不会被改写。

## 在独立训练主机运行

可在训练主机上按同样步骤安装 Lab、Arena 和任务依赖，直接运行上面的 `efc lab train` 和 `efc lab evaluate`。需要 GPU 训练时指定 `--device cuda`，物理仿真仍在 CPU 上运行。复制运行目录即可在兼容环境中评估或续训。

## 如何理解验收

- `walk.py` 用 50 Hz 固定前进 0.65 m/s 指令。77 维观测含仿真机体速度和姿态，31 维动作裁剪到 ±1，按 0.06 rad 叠加到冻结的 Arena 步态。每个机器人独立维护原策略历史。`contract.py` 记录关节顺序、限幅、PD、模型和基础权重指纹；团队比赛前核对本机契约。导出的是残差网络，不能直接替换基础步态权重。
- Lab 用固定留出种子和零残差对照。横向初始偏移 ±0.12 m、偏航 ±0.10 rad；走到 x≥1.5 m 成功，倒地、越界或超时失败。Arena `walking-test` 是固定 1v1，默认 5 秒，终场前移至少 1.5 m、未触发倒地或起身才通过。Lab 物理为 2 ms ×10，Arena 为 1 ms ×20，属于跨仿真配置验收。`match` 记录实际执行帧、比分与原生录像。
- `pool.py` 共享只读模型，每个环境有独立 MjData。可用时按需编译 C++ 线程池；单 worker 或编译不可用时串行。`bench` 包括基础步态、物理、观测、奖励、重置，不含 PPO 更新。无真机验证。
