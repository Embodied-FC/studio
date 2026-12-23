# EFC Studio

[![Editor: VS Code](https://img.shields.io/badge/Editor-VS%20Code-007acc?style=flat-square)](https://code.visualstudio.com/)
[![Images: Docker](https://img.shields.io/badge/Images-Docker-066ad8?style=flat-square)](https://www.docker.com/)
[![Behavior: BehaviorTree.CPP](https://img.shields.io/badge/Behavior-BehaviorTree.CPP-237046?style=flat-square)](https://www.behaviortree.dev/)
[![Physics: MuJoCo](https://img.shields.io/badge/Physics-MuJoCo-264b72?style=flat-square)](https://mujoco.org/)

**在 VS Code 里编写机器人足球战术，开一场比赛，追到决定动作的那一帧。**

EFC Studio 是机器人应用的开发、构建与部署工具，包含 VS Code 扩展和可独立安装的 `efc` CLI。从一段 Python 策略开始，既可以在源码蓝图里改动作条件，也可以在 Arena 本地比赛里选中一名球员，检查这次决策用了哪些输入、经过哪些节点、返回了什么动作。发现问题后，可以从一段录像中的位置开一场新比赛，试验修改后的策略。

[从零开始](#安装和开始) · [中文指南](docs/zh/index.md) · [本地比赛调试](docs/zh/debug.md) · [训练中心](docs/skill-training.md) · [CLI](cli/README.md)

![VS Code 内的真实 Playtest：左侧显示蓝方 2 号的策略调用和输入，右侧显示 Arena 比赛](docs/zh/images/debug-trace.png)

*Starter Team 调试实录：策略的射门距离检查返回 `true`。检查同一帧的后续分支，再对照对应时刻的 Arena 动作回执，即可追踪从决策到执行发生了什么。*

## 从策略到赛场

```mermaid
flowchart LR
    S["Python / BT.CPP XML 源码"] <-->|"查看和写回"| B["源码蓝图"]
    S --> O["Offline：同一输入验证动作"]
    S -->|"Starter Team 策略"| P["Arena Playtest：本地比赛"]
    P --> T["按球员查看实际决策轨迹"]
    P --> R["Arena 录像"]
    T --> B
    R -->|"以选定姿态启动新试验"| P
    S -->|"支持的 T2 Python 图"| N["原生 C++ 编排"]
    L["Lab：训练与评估"] --> K["导出步态技能"]
    K --> A["Arena：独立技能试跑"]
    Y["efc.yaml"] --> I["Team Project / efc CLI"]
    I --> W["球队配置的构建、打包与部署"]
```

| 你要做什么 | Studio 提供什么 |
| --- | --- |
| 改策略并审查实际差异 | 在 **Blueprint / Split / Code** 间切换。蓝图改动写回 Python 或 BehaviorTree.CPP XML；也可以直接改源码。T2 支持将相应的 Python 策略图编译为 C++，接入原生比赛程序。 |
| 解释一次传球、带球或射门 | 在 Starter Team 按 **F5** 调试，选中球员看实际调用和变量。可设条件断点；蓝图轨迹单步和 Arena 仿真单步各有自己的控制。 |
| 训练运动技能 | 在**训练中心**编辑任务蓝图、发起训练和评估。T2 行走可导出技能并在 Arena 独立试跑。需要脚本或批处理时使用同一任务和技能格式的 [Lab](lab/README.md)，命令入口为 `efc lab`。 |
| 把已有程序接入球队工程 | 让 `efc.yaml` 描述感知、策略、运动、模型和机器人资源；由 **Team Project** 或 `efc` CLI 运行同一套已配置的构建、打包、仿真、比赛、部署与发布任务。 |

## 安装和开始

**升级前**，请先等待旧版专用训练作业结束，或在旧版中取消。升级后，这些作业将不再显示，已提交到集群的作业仍会运行。

准备 Node.js、npm 和 Python 3.10+（Windows 使用 `python`，其他平台使用 `python3` 检查 VSIX 内容），在仓库根目录运行：

```sh
npm ci
npm run package:ide
```

安装生成的 `efc-studio.vsix`。在 VS Code 中，从活动栏或命令面板的 `EFC Studio: 新建项目` 可以在空窗口起步。

1. 选择「Python 足球示例」，输入名称和父目录。Studio 会打开 `striker.py` 的源码蓝图。
2. 选择蓝图 `striker`，运行目标选 **Offline**，点「启动调试」，输入 `{"ball_x":1.2,"ball_y":0.2,"visible":true}`。默认结果是 `Chase`。
3. 试着在 **Split** 视图把 `choose_action` 中的射门阈值从 `0.65` 米改成 `1.5` 米，确认右侧 Python 调用已更新并保存。用同一个输入运行 `striker`，结果应为 `Shoot`。逐步操作见[源码蓝图入门](docs/zh/graph.md)。
4. 想看动作在物理场上是否执行，准备 Arena 和 T2 软件运控，再用 **Starter Team** 模板按 **F5** 开一场本地比赛。环境和选球员、断点、录像操作见[比赛调试指南](docs/zh/debug.md)。

![VS Code 的 Split 视图：左侧改射门阈值，右侧同步显示 Python 调用](docs/zh/images/graph-split-parameter.png)

打包扩展不需要 CMake；Python SDK 可在虚拟环境中通过 `python3 -m pip install -e .` 安装。已有项目也可在 VS Code 或 Booster Studio 中打开相应的 `.py` 或 `.xml` 蓝图。

按所选运行方式准备 T2 工程、模型或 MuJoCo 环境。运行工作区代码、原生绑定或仿真前须信任对应源码和环境。

## 打开一个球队项目

在 VS Code 打开含 `efc.yaml` 的项目根目录，在 **EFC Studio → Team Project** 查看组件和执行工作流。
CLI 使用同一份清单。参见[清单、任务参数及 CLI 安装](docs/team-project.md)。

## 从一张空白蓝图开始

第一次使用，从 VS Code 左侧活动栏进入 **EFC Studio**，点「新建项目」，选择「空白 Python 蓝图」、输入项目名称，再选父文件夹。IDE 会打开新项目及其入口 `main.py`。已有项目中，也可以在「蓝图资产」旁点「新建 Python 蓝图」，另存为 `.py`。

初始图将 `value: float` 原样返回。把 `Clamp` 拖到画布空白处，在草稿中把输入和输出都连到 `value`，点「写入调用」。手动运行 `value = 1.5` 时，默认输出为 `1.0`。

点「图签名与子图」可编辑当前图或在同文件新建图。试着把返回类型改为 `str`，设置返回常量 `Chase` 并保存签名。选中 Return，设置 `value < 1`，勾选「分别返回常量」，填写 `Shoot` 和 `Chase`，点「创建分支」。选中 Branch 可修改条件或保留一路。

带抓手的节点可拖入。拖到具体输入引脚可指定目标；空白处一次暂存一个未接线草稿，确认前不写源码。选中可删除调用后按 Delete / Backspace。源码写回支持撤销，详见[编辑边界](docs/specification/python-graph-subset.md)。

## 从 0.7 升级

0.8 只把 Python Graph 和 BehaviorTree.CPP XML 作为可编辑的行为源码。C++ 函数通过注册绑定进入节点库；T2 的原生编排仍由 `brain/native.py` 生成，使用项目自己的编译工具链。扩展不再携带独立图解释器、网页演练服务和 UDP 演练接收器。

旧 `.brain.json` 不再注册为蓝图，也不会被覆盖或自动转换。需要查看旧工程时，使用你留存的 0.7 版扩展。迁移时先记录输入和动作，再用 Python 图或 XML 重建行为并对照输出，特别检查跨帧状态和回退逻辑。轨迹、实验场景、参数和项目索引仍可使用 JSON 或 JSONL；它们不定义第二套行为。

## 仓库结构

| 目录 | 职责 |
| --- | --- |
| `brain/` | SDK、节点注册、源码投影与写回、原生图编译 |
| `web/`、`vscode/` | 蓝图工作台、文档编辑与运行会话 |
| `cli/` | 独立 `efc` CLI 与扩展共用的清单和任务执行器 |
| `adapters/` | Offline、仿真、Booster、T2 和 ROS 2 接入 |
| `lab/`、`jobs/`、`trainers/` | 轨迹实验、作业管理、训练后端 |

## 使用指南

- [中文指南总览](docs/zh/index.md)：从第一张决策图、第一场本地比赛到训练和打包。
- [扩展使用说明](vscode/README.md)：安装、源码蓝图、运行目标及配置。
- [源码蓝图指南](docs/source-blueprints.md)和 [SDK](docs/sdk/README.md)：节点、图、编辑和轨迹。
- [运行与调试](docs/source-runtime.md)：Offline、RoboVerse、Booster 和 ROS 2 的能力与边界。
- [T2 原生运行](docs/t2-runtime.md)和[源码图编译](docs/native-graphs.md)：使用 T2 自己的 MainTree 与构建。
- [技能训练与模型管理](docs/skill-training.md)：通过 Lab 训练、评估技能并在 Arena 试跑。
- [ROS 2 观测与实机边界](docs/robot-safety.md)。

源码轨迹可用于奖励诊断及 AO 训练实验；缺少必要的相机球观测或比赛状态时，对应诊断和训练不可用。重评分只比较已记录轨迹，不代表策略性能改善。

## 许可证

Studio 自有代码、模板和文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）。
第三方依赖、字体和外部模型或权重各自遵循其许可。VSIX 在 `out/licenses/` 附带随包分发的第三方声明。

## 开发验证

```sh
npm test
npm run test:source
npm run test:ide
npm run test:ide -- --new-project
```

部分集成测试需要外部工程及环境，详见各指南。
