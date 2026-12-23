# EFC Studio 扩展

在 VS Code 中打开包含 `efc.yaml` 的受信任项目文件夹，在 **EFC Studio → Team Project** 查看
Perception、Brain、Motion、Models 和 Robot。工作流调用清单已配置的 Build、Package、Run、Play、Deploy 和 Publish，
任务日志与取消操作均可在 IDE 中查看。不使用 IDE 时可独立安装 `efc` CLI。详见仓库的 `docs/team-project.md`。

在 VS Code 或 Booster Studio 中，右键 `.py` 或 `.xml`，选择 `EFC Studio: 打开源码蓝图`。Blueprint 展示源码图，Split 并排展示源码，Code 使用原生文本编辑器。左侧资产列表可切换当前项目中的图。

## 安装与新建项目

**升级前**，请先等待旧版专用训练作业结束，或在旧版中取消。升级后，这些作业将不再显示，已提交到集群的作业仍会运行。

在仓库根目录运行 `npm ci` 和 `npm run package:ide`，安装生成的 `efc-studio.vsix`。Python SDK 可在虚拟环境通过 `python3 -m pip install -e .` 安装。

在 VS Code 左侧活动栏点 **EFC Studio → 新建项目**，也可从命令面板运行 `EFC Studio: 新建项目`。
空窗口也能使用。
选择模板、输入项目名、选定父文件夹后，IDE 会打开新项目文件夹及其入口蓝图。已有工作区时，新项目会在另一个窗口打开。
取消选择不会创建文件；如果目标名称已被占用，向导会提示并保留原文件。

| 模板 | 入口 | 内容 |
| --- | --- | --- |
| 空白 Python 蓝图 | `main.py` | 一张原样返回输入的决策图，可直接继续编辑 |
| Python 足球示例 | `striker.py` | Python 行为、决策、技能图及 BehaviorTree.CPP XML |
| C++ 节点 + Python 蓝图 | `decision.py` | C++ 源码和供蓝图编辑用的静态签名，运行前需要按项目 README 手动构建 |

要把示例加入现有工作区，可继续使用 `EFC Studio: 创建示例工程`。打开足球示例的 `striker.py` 并选中 `striker`，选择 Offline，在输入框填入：

```json
[{"ball_x":0.3,"ball_y":0.2,"visible":true},{"ball_x":2,"ball_y":0,"visible":true},{"ball_x":0,"ball_y":0,"visible":false}]
```

默认阈值下依次得到 `Shoot`、`Chase`、`Search`。也可运行示例并加载保存的轨迹，详见仓库的 `docs/source-blueprints.md`。

## 运行与调试

选择源码图和目标后启动调试或附加已登记进程。Offline 可运行 Python 图或重放 T2 原生输入带；Booster 目标运行官方 3v3 策略；ROS 2 目标订阅真实事件。目标所需依赖、输入和控制范围见仓库的 `docs/source-runtime.md`。

RoboVerse 可以从 T2 XML 或原生 Python 策略蓝图部署调试，或附加到已有的模拟器 Fleet。仿真真值由独立只读连接显示。应用构建、附加和观战设置见 `docs/t2-runtime.md`。

静态打开文件不会执行项目代码；启动运行会执行受信任的源码及其依赖。冻结和单步是查看已接收轨迹，不暂停被调试进程或仿真物理。T2 原生记录按事件采样，不代表完整 tick 历史。

## 训练与实验

在训练中心训练、评估和导出技能，详见仓库的 `docs/skill-training.md`。回放或冻结源码轨迹时选择「从当前帧创建实验」，使用当前球员到该帧为止的轨迹；工具栏「实验工作台」可导入场景或查看作业。AO 目标需要明确的 PLAY 状态和距离大于 1 米的可见相机机身坐标，缺失字段时无法派生。重评分不会重新运行策略或修改 AO 奖励。

配置项可在设置中搜索 `brainStudio`，其中 `sourcePython`、`t2NativeRoot`、`t2BtcppPrefix`、`rosPython` 和 `skillPython` 分别指定源码运行、T2 原生构建、ROS 与 Lab 环境。AO 使用 `aoRoot`、`aoPython` 和 `aoGait`；训练作业可由 `jobRoot` 和 `slurmPartition` 配置。更多配置与约束见仓库的运行和训练指南。

从「蓝图资产」新建 Python 蓝图。选 Entry 编辑签名或添加同文件子图，选 Return 创建分支，选 Branch 修改条件或保留一路。节点可拖到具体引脚，或拖到空白处暂存一个草稿，指定位置和参数后写入调用。Delete / Backspace 可移除可安全删除的调用。详见仓库 `docs/specification/python-graph-subset.md`。
