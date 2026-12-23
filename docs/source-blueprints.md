# 源码蓝图：从一个函数到比赛实录

要查「刚才为什么追球」，在 IDE 打开当时的 `.py` 或 `.xml`，加载原程序采集的执行记录。
要问「换一个阈值会怎样」，修改源码再运行。
也可以直接从源码工具栏[启动或附加运行时](source-runtime.md)；下文侧重静态编辑和已录制数据。
原始调用不会由演练结果补齐。保存源码也不会热更新一个已启动的 Python 进程。

```mermaid
flowchart LR
  P[".py / .xml 主文档"] --> S["静态解析和类型检查"]
  S --> V["源码蓝图"]
  V --> E["带文档版本和摘要的局部编辑"]
  E --> P
  P --> A["由开发者启动原程序"]
  A --> R["Python 调用 / Booster 探针 / T2 教师记录 / ROS 2"]
  R --> T["只读 JSON 或 JSONL"]
  T --> V
  P --> G["brain.native：编译受支持的 Python 策略图"]
  G --> N["C++17 策略函数 + C++ 算法节点"]
  N --> B["T2 原生 MainTree"]
  B --> R
```

在已接入的 T2 项目中，`.py` 同时是正式策略的编译输入。参见[源码图到比赛程序](native-graphs.md)。

## 1. 自己写一个节点

在受信任的文件夹里创建 `.py`，右键选择 `EFC Studio: 打开源码蓝图`。需要 Python 3.10+，
无需给工作区装扩展依赖。只定义一个节点也能看到类型和默认值。

```python
import brain as br

@br.node(params={"radius": br.param(label="Control range", min=0.1, max=4.0, step=0.05, unit="m")})
def close_enough(distance: float, radius: float = 0.65) -> bool:
    return distance <= radius

@br.decision_graph
def decide(distance: float) -> str:
    if close_enough(distance, radius=0.65):
        return "Shoot"
    return "Chase"
```

在节点库改 `close_enough` 的默认值，只影响没传 `radius` 的调用。上面显式指定了
`radius=0.65`，要改变本次判断，选 `decide` 图中的调用节点。改为 `1.5`，查看编辑器的
源码差异，再用 IDE 撤销。源码暂时不合法时先修语法，不会用过期的图覆盖文本。

`@br.node` 函数体写普通 Python；三个图装饰器 `@br.behavior_graph`、`@br.decision_graph`、
`@br.skill_graph` 区分用途，不改变 Python 的分支和返回语义。静态分析支持同一文件中有类型标注
的同步函数、每行一次直接调用、调用结果赋值、`if/elif/else`、简单比较和返回。可以改字面量、
切换作用域中类型兼容的数据来源、替换同签名调用、在线上插入单输入函数。复杂循环、网络调用、
跨模块导入放在节点内部；动态派发、递归图、分支合流后有多个不同定义的变量不做图编辑。
画布位置不是程序语义。结构不支持时继续在文本里写，不会重排整个文件。

要在多份图之间复用 `close_enough`，把它和 `import brain as br` 移到
`node/range_check.py`，把图放到相邻的 `graph/decide.py`。保留图文件自己的 `import brain as br`，
再加 `from node.range_check import close_enough`，调用不变。C++ 节点也用相同导入方式，
例如从 `node/football_nodes.pyi` 读取声明、运行时加载配套的本机绑定。原 `cpp-source`
示例的同目录 `from football_nodes import can_shoot` 仍可用。

打开 `graph/decide.py`，项目节点库会显示 `node/` 中尚未导入的节点，可按模块名搜索。
选中图中的调用，再从库中执行兼容替换或插入，Studio 会同时补上显式 import。卡片
「跳转到源码」定位实现或声明；双击子图进入蓝图；工具栏「查看源码」定位当前调用行。
静态投影不导入模块。录制时用 [`br.trace_file`](sdk/trace.md) 将实际导入的节点纳入版本检查。
详见 [SDK 手册](sdk/README.md)及[图语法](specification/python-graph-subset.md)。

## 2. 录一次，再改一次

执行 `EFC Studio: 创建示例工程`，选择 `python-source`。命令创建新的
`efc-studio-python-source/` 并打开蓝图。选择 Split 可查看源码。以下命令只运行自己的示例，不运行官方 Agent。
在自己的虚拟环境中，从 EFC Studio 仓库根目录安装 Python SDK，然后进入新创建的目录：

```sh
python3 -m pip install -e .
cd /path/to/efc-studio-python-source
python3 striker.py > before.json
```

1. 在 `striker.py` 的蓝图中点「回放」，选 `before.json`。单步到 `in_range`，
   输入球距约 1.217 m，阈值 0.65 m，返回 `False`，最终为 `Chase`。
2. 切到 `choose_action`，把 `In shooting range` 节点的 `Control range` 改为 `1.5` 并保存。
   重新运行 `python3 striker.py > after.json`。加载 `after.json`，同一输入此时得到 `Shoot`。
3. 旧记录包含源码摘要，修改后会被拒绝。撤销并保存即可恢复原版本。

SDK 的 `with br.trace() as events:` 只在显式开启时记录被装饰的调用。用
`br.trace_record(source_bytes, events, result)` 绑定到对应源码。默认不记录任意对象内部状态，
不推断没记录的分支或返回节点。参见[完整示例](../vscode/examples/python-source/striker.py)。

## 3. 接入原项目

| 工程 | 接入和边界 |
| --- | --- |
| Booster 3v3 | 原 `src/player.py` 投影 `Player.attack`，三个距离只改 `src/param.py`。已知分支结构变化时拒绝编辑。原 `SoccerSimAgent.play`、框架、部署文件不变。探针要由调试宿主显式接入，不自动注入。 |
| [BehaviorTree.CPP](../adapters/behaviortree/__init__.py) | 打开 `.xml`，改已有端口、黑板绑定、条件、同级顺序。修改局部字节区间，保留其余注释、引号、换行和未识别节点；不运行树、不展开实体、不模拟 C++ 任务。 |
| [ROS 2](../adapters/ros2/README.md) | `rclpy`、`rclcpp` 在应用内发布真实事件，录制器订阅 `/brain_studio/trace`。这是可选的观测通道，不是远程运动接口；没有 ROS 的 IDE 可以读取文件。 |
| [T2](t2-runtime.md) | 从 `src/brain/src/behaviortree/game.xml` 进入 `StrikerPlay`，加载同一工程录制的 `teacher_*.jsonl`，查看原生叶节点事件。也可以用原始输入带运行 Offline。 |

外部子树只在点击时查找，要求本地受信任工作区、直接引用、相对路径且不离开源码目录。
遇到 `ros_pkg`、同名多定义或跨目录别名，不猜测目标。同文件子树仍可打开。当前不是完整
ROS 包资源解析器，也不会把全部 include 静态拼成一棵树。

Booster 和 ROS 2 的「跟随执行轨迹」只读本地 `.jsonl` / `.ndjson` 完整新行，最多保留
128 帧和 4 MiB。停止跟随后可以单步；文件被替换、截断或源码变动时会停。普通离线回放限制为
32 MiB、20,000 帧、每帧 256 个事件。T2 教师文件只离线加载。没有 `sourceHash` 时标注
「版本未核验」；无法唯一定位的叶保留原名、UID 和状态，不按名字猜一个节点高亮。

## 4. 开发验证

先按[安装说明](../README.md#安装和开始)准备依赖。运行 `npm run test:source` 检查投影、编辑和运行行为；运行 `npm test` 检查扩展宿主和运行适配器。源码测试建议 CPython 3.12+，较低版本不含 `sys.monitoring`。

可选集成面向自己安装的外部工程。以下变量按需设置，缺少外部环境的检查会跳过：

| 目标 | 可选配置 |
| --- | --- |
| Booster | `BOOSTER_3V3_ROOT` 指向官方 3v3 源码；需要录制示例轨迹时，运行 `python3 -B test/booster-source`。该命令需要 Apple `container` 或 `BRAIN_CONTAINER=docker`，以及 `python:3.12-slim` 镜像，生成 `test-results/booster-source.jsonl`。 |
| T2 | `T2_RUNTIME_ROOT` 指向已生成原生绑定的工作区。若需检查桌面回放，分别将 `T2_SOURCE_XML` 和 `T2_SOURCE_TRACE` 指向匹配的 XML 和本机录制的教师记录；`T2_MAIN_TREE_XML` 可指定入口树。 |
| ROS 2 | 用[双语言适配器示例](../adapters/ros2/README.md)测试本机发布和录制。 |

`npm run test:source-ide` 使用临时 VS Code 用户目录和工作区副本。要验证 Booster 轨迹回放，将 `BOOSTER_SOURCE_TRACE` 指向录制文件，并设置 `BOOSTER_3V3_ROOT`。若已安装 Booster Studio，可用 `npm run test:source-ide -- --booster` 在该编辑器中执行检查。
