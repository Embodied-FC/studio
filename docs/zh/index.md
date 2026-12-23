# EFC Studio 中文指南

[仓库首页](../../README.md) · [扩展安装](../../vscode/README.md#安装与新建项目) · [Starter Team 模板](../../templates/starter-team/README.md)

EFC Studio 是在 VS Code 里开发机器人足球应用的工作台。打开一段 Python 决策代码，可以切换到蓝图，改一条条件并用原输入重试。开一场 Arena 本地比赛后，可以跟着一名球员看它实际走过的决策路径，检查机器人是否执行了动作，再从录像的位置试一版新的策略。球队也可以在这里管理训练任务，或者用自己的 `efc.yaml` 接入构建、镜像和部署流程。

![VS Code 实际运行 Starter Team：左侧为 Playtest 断点快照，右侧 Arena 比赛已经暂停](images/debug-breakpoint.png)

*在本地 5v5 中捕捉蓝方 2 号的一次决策。左侧显示命中的策略帧；右侧是 Arena 暂停下来的物理场景。两处时间可能因暂停请求的延迟而不同。*

## 第一次使用

1. 准备 Node.js、npm、Python 3.10 或更新版本和 VS Code。在 Studio 源码目录运行 `npm ci`、`npm run package:ide`，然后在 VS Code 的扩展菜单中选择「从 VSIX 安装」，打开生成的 `efc-studio.vsix`。
2. 点 **EFC Studio → 新建项目 → Python 足球示例**，选择项目名称和位置。打开入口 `striker.py` 的蓝图，选 **Offline** 并启动调试。输入 `{"ball_x":1.2,"ball_y":0.2,"visible":true}`，默认结果是 `Chase`。这一步无需 Arena。
3. 切到 **Split**，按[第一张源码蓝图](graph.md)修改射门距离，再用同一个输入验证 `Chase` 变为 `Shoot`。先看源码差异，再用轨迹检查节点收到和返回的值。
4. 想做整场验证，按[本地比赛环境](../playtest.md#环境)准备 Arena 和 T2 软件运控，再新建 **Starter Team**，按 **F5**。打开并排观战，在球场上选一个球员，对照它的[决策轨迹和运动回执](debug.md)。

## 按你要做的事找指南

| 目标 | 从这里开始 | 你会得到什么 |
| --- | --- | --- |
| 第一次改一张图 | [源码蓝图](graph.md) | 同一输入的两次 Offline 结果和可审查的 Python 差异 |
| 写自己的节点和策略 | [Brain 图语言](brain.md) · [离线决策训练](decision.md) | 能用源码和蓝图共同维护的策略与节点 |
| 查明球员为什么做了这个动作 | [Playtest 调试](debug.md) | 有实际输入和输出的决策帧、条件断点与录像起点 |
| 自定义奖励和终止条件 | [训练任务 DSL](dsl.md) · [运行训练与评估](training.md) | 可保存、复跑、比较的训练任务和报告 |
| 让 T2 在 Arena 试跑自定义步态 | [自定义步态](gait.md) | 带策略指纹和执行记录的独立仿真试跑 |
| 维护整队项目或打包镜像 | [球队项目](team.md) · [球队镜像](images.md) | `efc.yaml` 工作流和经过平台与入口检查的本机镜像 |
| 训练从传感器到关节的策略 | [端到端训练示例](end-to-end.md) | 在 T2 仿真中训练并评估短时站立 |

## 看懂三个运行边界

- **Offline** 执行源码并记录动作意图。`Shoot` 说明策略返回了这个动作，不代表球已射出。
- **Arena Playtest** 运行整场本地比赛。用蓝图确认策略返回值，再用 Arena 确认席位收到的指令和实际执行。录像重跑主要从已记录的机器人与球的姿态重建场景，策略与运控的内部状态会重新开始。
- **Lab 与技能试跑** 用于训练、评估和独立验证。导出的 T2 步态可以在 Arena 定速场景验证，常规整队 Playtest 或真机需要球队自己的运控接入和独立验收。

深入使用可参阅 [Brain SDK](../sdk/README.md)、[原生图编译](../native-graphs.md)、[T2 原生运行](../t2-runtime.md)、[运行目标](../source-runtime.md)和 [CLI 清单](../team-project.md)。
