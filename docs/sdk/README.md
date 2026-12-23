# EFC Studio SDK 快速上手

从一个能运行的 Python 前锋开始。它把一个球的观测转成意图，并记录这次执行。需要 Python 3.10+ 和已安装的 [EFC Studio IDE 扩展](../../vscode/README.md)；运行示例本身不需要仿真器。

1. 在 EFC Studio 仓库根目录，使用虚拟环境运行 `python3 -m pip install -e .`。
2. 在 IDE 执行 `EFC Studio: 创建示例工程`，选 `python-source`。打开新工程的 `striker.py` 和源码蓝图，切换到 `choose_action`。
3. 在新工程根目录运行 `python3 striker.py > before.json`。在蓝图的「回放」选择 `before.json`，查看 `in_range` 的输入、返回值与最终意图 `Chase`。
4. 在 `choose_action` 的调用节点把 `Control range` 从 `0.65` 改为 `1.5`，保存并运行 `python3 striker.py > after.json`。用同一输入得到 `Shoot`；修改前的文件和轨迹要配对使用。

| 想做什么 | 从哪里开始 | 状态 |
| --- | --- | --- |
| 把普通 Python 函数放入节点库 | [Node](node.md) | Implemented |
| 编排 Python 行为、Utility 决策、技能，或查看 BT XML | [Graph](graph.md) · [Python 静态子集](../specification/python-graph-subset.md) | 静态投影已实现；Python 局部回写为 Experimental |
| 修改默认值或某一次调用的实参 | [Parameter](parameter.md) | Implemented，受静态回写范围限制 |
| 录一段真实执行并逐步回看 | [Trace](trace.md) | Implemented |
| 从源码启动或用 `DebugSession` 附加 | [运行目标与进程协议](../source-runtime.md) | Implemented |
| 训练、评估和导出技能 | [技能训练](../skill-training.md) | Implemented |
| 从 Python 图调用已编译节点 | [C++ 节点注册](../specification/cpp-node-registration.md) | 见注册规范 |
| 管理追球等跨帧动作 | [Task](task.md) | Proposed |
| 把检测点、目标和轨迹画到空间视图 | [DebugDraw](debug-draw.md) | Proposed |

静态打开 `.py` 或 `.xml` 不会运行工作区代码。要了解如何接入现有应用，见[源码蓝图完整指南](../source-blueprints.md)。
