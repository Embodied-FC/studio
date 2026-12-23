# 从源码图到比赛程序

在配套 T2 项目里，**Python 函数是策略源文件**。Studio 修改当前文档中的局部表达式；
用代码编辑器或 Coding Agent 改同一份文件，视图会重新投影。没有第二份 JSON 策略。
T2 已带 `.brain-studio/graphs.json`，仅把 XML 注册名关联到文件和函数。编辑现有图无需另写 JSON；
只有为新的 XML 标签添加跨文件导航时才需增加关联。关联本身不改变正式树的调用。

## 节点类型与标准库

`category` 是业务分组，`role` 是用途，来源由 SDK 识别。流程结构是内建节点，`brain.std` 是标准库，其他 Python / C++ 函数由项目提供。球权、裁判规则、Chase 和执行器留在项目里。

```python
import brain as br
from brain.std import normalize, response_curve

@br.node(role="condition", category="Pass")
def safe(score: float) -> bool:
    return score >= 0.5

@br.decision_graph
def consider(clearance: float) -> bool:
    space = normalize(clearance, lower=0.0, upper=2.0)
    score = response_curve(space, exponent=2.0)
    return safe(score)
```

上例的 `safe` 为 Python 实现，部署到原生图前应换为注册的 C++ 节点。标准库直接由 SDK 从同一份实现生成 C++17。
标准节点用 `from brain.std import 名称` 显式引入，不支持别名和星号。在已有变量连线上插入时，Studio 自动添加导入并写出可调默认值；已有同名项目符号优先。标准库变更后，引用它的图需要重新录制，原生程序需要重新编译。

| 角色 | 编辑规则 |
| --- | --- |
| `function`（旧节点默认）、`pure` | 普通函数、纯计算；端口兼容且其余输入有默认值时可插入 |
| `condition`、`scorer` | 判断必须返回 `bool`，评分必须返回 `int` 或 `float`；同样检查端口 |
| `stateful`、`inference`、`task`、`command`、`debug` | 状态、推理、任务、命令、调试。须显式编排，不能作为普通连线变换插入 |

替换要求角色和签名兼容。角色是声明，不提供纯度证明、缓存、异步调度、权限控制或副作用隔离。

标准库：`clamp` 限幅，`normalize` 饱和归一化（零跨度返回 0），`lerp` 线性插值，`distance_2d` 同坐标系距离，`interval_elapsed` 使用显式秒时间戳，`response_curve` 幂曲线，`weighted_sum` 两项加权，`argmax` 二选一（平局选 0）。

## 第一次打开

1. 用 EFC Studio 0.8.0 或更新版本在 VS Code 或 Booster Studio 打开 T2 根目录的 `T2-Blueprints.code-workspace`，使用 Python 3.10+。
   也可以在受信任的本地文件夹里右键 `.py` 或 `.xml` 选择 `EFC Studio: 打开源码蓝图`。
2. 打开 `src/brain/src/behaviortree/game.xml`，进入 `StrikerPlay` 子树，双击 `StrikerDecide`
   或 `ChasePolicy` 进入策略图。节点的「跳转到源码」打开定义，工具栏「查看源码」定位当前调用行。
3. 静态浏览读取 `src/brain/src/node` 中的 `.pyi` 声明，不加载模型或动态库。原生节点在
   Offline Python 中执行前，用配套 SDK 生成同目录的 `<模块>.py` 和本机动态库：

```sh
export BRAIN_STUDIO_ROOT=/path/to/studio
export STUDIO_PYTHON=/path/to/python3
scripts/test_studio.sh --build-only
```

| 要改的行为 | `src/brain/src/` | 正式程序中的职责 |
| --- | --- | --- |
| 前锋与持球门将 | `graph/striker.py` | `StrikerDecide`、`GoalieDecide`、丢球宽限与射门判断。球历史、开球权限、滞回和最终保护仍在 C++。 |
| 门将模式和后卫备选 | `graph/keeper.py`、`graph/defender.py` | 当前比赛后卫和前锋共用 `StrikerPlay → StrikerDecide`，未启用 `DefenderDecide`。 |
| 助攻 | `graph/assist.py` | 补门、接应、让出传球路线或回归阵型，计算 Utility 候选分数并处理平分。 |
| 追球 | `graph/chase.py` | `ChasePolicy` 选择推理、复用或回退；`ChaseSpeedScale` 调整平移减速。网络、缓存和运动输出仍在 C++。 |
| 接球者 | `graph/receiver.py` | 规则和 Utility 评分、平分比较。候选资格及 learned 推理仍在 C++。 |
| 回场和示例 | `graph/leaves.py`、`graph/simple.py` | `GoBackInField` 接入比赛；`NewDecide` 属于 `test-kick.xml`，`FaceInFieldIfUnsafe` 不在当前正式树。 |

## 改一次决策

在 `StrikerDecide` 中选择 `reason` 为 `ball_outside_close_control_range` 的 `Select action`，
将 `action` 从 `Chase` 改为 `Find`，保存。在 `Offline` 输入框填入
`src/brain/test/graphs/examples/StrikerDecide.json` 的帧数组。首帧动作应改变，另外两帧应仍为
`Shoot` 和 `Assist`。这是隔离验证例子，试完撤销该修改；不要直接把该分支部署给机器人。

要看正式程序结果，使用已有的 ROS 构建目录。`brain_replay` 是通过 T2 的
`tools/brain_shadow/replay.cmake` 配置的测试目标，普通部署构建只需 `brain_node`。

```sh
cmake --build "$T2_NATIVE_ROOT/build/brain" --target brain_node brain_replay -j4
```

从 XML 选 `Offline` 并提供带 `ns` 和 `events` 的原始输入带，或选 `RoboVerse` 部署、调试原生仿真比赛。
启动前核验实际二进制中每份图、对应节点签名和编译器的摘要。**保存不会热更新比赛进程**。
XML 中明确传入的阈值或 C++ 传入的配置会覆盖 Python 默认参数。例如修改 `decide_shot`
的默认射门距离只影响省略该参数的调用，不能代替修改比赛配置。
导入 `teacher_*.jsonl` 只会查看原有叶事件，不能重算策略或推导出 Python 的逐节点执行轨迹。

## SDK 与构建

T2 的 `src/brain/src/graph/` 存放策略，`src/brain/src/node/` 存放共享节点签名和本机绑定，
`node/cpp/` 存放节点的 C++ 实现和注册；行为树 XML 位于 `src/brain/src/behaviortree/`，
比赛宿主和原生任务位于 `src/brain/native/`。同一节点库可由多个图导入，例如
`striker.py` 和 `defender.py` 都使用 `from node.ball_evidence_nodes import has_ball_location`。
一个图也可导入多个库。项目节点库中对未导入节点执行兼容替换或插入，会同时写入显式导入。

改动 C++ 函数或注册后，用 `scripts/test_studio.sh --update-signatures` 更新并审查 `.pyi`，
再运行 `scripts/test_studio.sh` 建本机绑定并测试。脚本使用 `brain.cpp stub` 生成可提交的声明，
用 `brain.cpp bind` 生成当前平台的绑定，两者均只对可信的自建库运行。下面是独立编译
一张图的例子；正式构建的 CMake 会根据导入自动选择头文件和依赖：

```sh
python3 -m brain.native src/brain/src/graph/striker.py --native-contract \
  --include node/cpp/ball_evidence_nodes.h --include node/cpp/striker_nodes.h \
  --output build/striker.h
```

`brain.native` 静态读取图及其实际导入的节点声明，不运行 Python 模块。生成的 C++17
入口是 `brain::graphs::<函数名>`，包含图调用、分支、赋值和返回，支持 `bool`、`int32`、
`double`、`std::string_view` 和扁平记录构造。字符串视图不拥有输入，调用方必须保证生存期。
子图仍在同一文件。普通 Python `@br.node` 可共享给 Offline 图；只有受支持的静态记录构造
或范围守卫能编译为原生策略，循环、动态分派、模型推理和跨帧状态留在宿主或注册的 C++ 节点里。
未导入的项目节点不会进入策略摘要。通用 SDK 仍支持[旧版同目录 C++ 绑定](specification/cpp-node-registration.md)。

默认生成的代码会校验数值、参数范围与非有限节点返回值，调用方应处理失败。
T2 的 CMake 显式使用 `--native-contract`，按已有 C++ 契约直接调用，保留尚无候选人时
`best_score = -infinity` 等约定；这不是面向外部 JSON 的校验模式。手动 Offline 输入始终独立校验。
编辑器在写回 T2 策略前做静态生成检查。应用策略前仍需重建 C++ 程序，并用目标运行环境验证。
