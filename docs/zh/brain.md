# Brain 图语言参考

Brain 图是用 Python 函数写成的流程。EFC Studio 从 `.py` 读取调用、分支和返回并投影成蓝图；画布编辑会修改同一份源码。图决定何时读状态、调用技能或发出命令；节点实现计算、状态更新、推理和设备操作。Python 本身能运行的写法比图语言多。

| 路径 | 读取与执行 | 成功说明什么 |
| --- | --- | --- |
| 静态投影 | `brain.source.inspect_source` 检查 Python 语法、声明、调用和数据流；不导入或执行用户程序 | Studio 能展示这张图，符合相应编辑约束的部分可写回 |
| Python／Offline | CPython 执行保存的源码及节点；Offline 先验证手动帧参数，记录实际调用 | 给定输入在对应 Python 环境中的执行结果 |
| C++17 原生图 | `brain.native` 静态生成头文件，由应用编译、链接和调用 | 编译通过后可由 C++ 宿主运行；宿主仍负责输入、时钟、状态和设备 |

BehaviorTree.CPP 的 XML 是另一种可投影的源文件。XML 可以在宿主的注册节点中调用已编译的 Brain 图；`Sequence` 等行为树容器的语义来自 BehaviorTree.CPP。参见[行为树接入](../source-blueprints.md#3-接入原项目)和[从源码图到比赛程序](../native-graphs.md)。

## 声明与名称解析

从 `brain` 显式导入 SDK，使用下面的装饰器。可写 `import brain as br`，也可写 `from brain import decision_graph as decision`。静态分析按模块中出现的导入识别装饰器，不求值包装函数、变量或动态别名。

| 声明 | 用途 | 可选关键字 |
| --- | --- | --- |
| `@br.behavior_graph` | 行为入口与组合流程 | `label`、`params`、旧版 `pilot` |
| `@br.decision_graph` | 决策、条件和评分选择 | 同上 |
| `@br.skill_graph` | 组织技能内部步骤 | 同上 |
| `@br.node` | 定义图可调用的节点 | `label`、`category`、`params`、`role` |

三类图共用一套控制流。`Behavior` 不自带 tick；`Decision` 不自动挑最高分；`Skill` 不自带执行器。宿主决定何时调用图。图可以在同一文件里调用任何类别的子图，过程与普通 Python 函数调用相同。

- 图和节点都是顶层、同步的 `def`，恰好一个 Brain 装饰器；可写裸装饰器或带关键字的形式。图可以额外叠加普通装饰器以便静态查看和编辑；Offline 与原生编译拒绝这种叠加。节点不支持叠加。
- 每个输入和返回值都须标注类型。支持普通参数和 `*` 后的仅限关键字参数；`/`、`*args`、`**kwargs` 及名为 `next` 的输入不支持。
- `label` 与 `category` 必须是字符串；省略标题使用函数名，省略节点分组使用 `Node`。图类别由装饰器决定。
- `pilot` 只能是布尔字面量。旧图用 `pilot=True` 时须返回 `str` 或 `dict`；该标记仍可读取和离线运行，整图 MuJoCo Pilot 已退役。
- 本文件的图和节点、显式导入的共享节点构成调用目录。目录名称不能被模块级声明重绑定，也不能被图的输入或赋值遮蔽。递归与互相递归的静态调用会被拒绝。普通 Python 辅助函数可以写在模块里，并由节点体调用。

| 节点来源 | 写法与约束 |
| --- | --- |
| 本文件 | 直接用 `@br.node` 定义；用名字调用 |
| Brain 标准库 | `from brain.std import clamp, normalize`；按原名导入 |
| 项目共享 Python 节点或 C++ 签名 | 在 `graph/` 下的图中写 `from node.scoring import score`，查相邻 `node/scoring.py` 或 `node/scoring.pyi`；模块名为单层公开 ASCII 标识符 |
| 旧版同目录 C++ 绑定 | `from football_nodes import can_shoot`；模块名以 `_nodes` 结尾，须由 SDK 生成 |

标准和项目节点从模块顶层显式、按原名导入。不支持模块属性调用、导入别名、星号、相对或嵌套节点模块。项目节点模块可有普通 Python 实现与依赖，Brain 声明限 `@br.node`，不能从另一张图导入子图。静态查看和原生生成优先读取 `.pyi`；执行需要 `.py`，C++ 包装还需要当前平台的动态库。Studio 不沿任意 `sys.path` 查找项目节点；文件加载器每张图最多读取 16 个节点模块，单文件最多 512 KiB，合计最多 2 MiB，拒绝绑定符号链接。C++ 节点的注册与签名生成见[节点 ABI](../specification/cpp-node-registration.md)。

## 类型、字面量与默认值

图端口类型取自 Python AST 转写出的标注文本。接线要求类型同名，唯一的隐式兼容是 `int` 可接到 `float`；`bool` 和 `int` 保持不同。用端口传递 `Pose`、`dict` 等复杂对象时，静态投影只匹配相同标注，不检查字段、继承或对象实际类型。建议直接写 `float` 等标注，带引号的标注在静态层是另一段文本。

| 写法 | 静态规则 |
| --- | --- |
| `True`、`False` | `bool`；不接受整数或字符串来代替 |
| `3`、`-7` | `int`；范围为 `-(2**53-1)` 到 `2**53-1`，原生 C++ 的整数限制更窄 |
| `0.5`、`1e-3` | `float`；须有限，不接受 `NaN` 或正负无穷 |
| `"Chase"` | `str` |
| `-> None` | 无数据输出的图可以用裸 `return`，或走到函数末尾；`None` 本身不是可编辑字面量 |

调用、默认值和图返回支持表中的标量；默认值须有兼容的标注。表达式如 `2 * radius`、容器字面量如 `{"x": 0}` 都不属于图中的值；由节点计算或构造，然后沿端口传递。向节点传变量时，静态层检查它的端口类型，不检查变量运行时的值，也不做 Python 数值转换。

`params` 是以形参名为键的字面字典。值可写 `br.param(...)` 或等价的字面提示字典：

```python
import brain as br


@br.decision_graph(params={"radius": br.param(min=0.0, max=5.0, step=0.05, unit="m")})
def inside(distance: float, radius: float = 0.65) -> bool:
    if distance <= radius:
        return True
    return False
```

`label`、`unit` 是字符串；`min`、`max`、`step` 是有限数值，`min <= max`，`step > 0`；`choices` 是非空的标量列表或元组。`min`、`max`、`choices` 用于校验声明默认值、调用里的显式字面量及 Offline 入口值；`step` 只提示步幅。`params` 不产生默认值，不做单位换算或舍入，直接在 Python 中调用图或节点也不会因这些提示自动验证动态参数。显式实参优先于默认值；修改定义只影响省略该实参的调用。导入节点的默认值在调用图中只读。参见[参数](../sdk/parameter.md)。

## 图体语法和数据流

下表是可投影图体的语法。缩进、续行和词法跟随 Python；编辑器只有在能安全定位和改写时才提供写回操作。

| 结构 | 形式与语义 |
| --- | --- |
| 起始文档字符串 | `def` 下的首条字符串可作说明，投影不生成节点 |
| 调用 | `action(target)`：直接按名字调用目录里的函数。实参只能是当前可用的名字或标量字面量。支持位置参数和关键字参数，省略时读定义的默认值；不能展开实参。每个源码行至多放一次调用 |
| 调用结果 | `score = compute(distance)` 或 `score: float = compute(distance)`；左侧是单名，数据端口类型来自调用目标的返回标注。赋值只影响后续语句的可用数据源 |
| 条件 | `if visible:`、`elif ready(distance):` 或 `if score >= 0.5:`；条件是 `bool` 变量或字面量、返回 `bool` 的直接调用，或一次 `== != < <= > >=` 比较。比较两侧各用一个可用名字或标量字面量；整个条件可加一层 `not` |
| 分支块 | 支持嵌套的 `if/elif/else`。按 Python 顺序判断，选中后跳过同一分支链的其余分支。没有 `else` 时，条件为假继续执行下一条语句 |
| 返回 | `return score`、`return "Chase"`、`return choose(distance)` 或 `-> None` 图里的裸 `return`；非 `None` 图的所有路径必须返回兼容的值。返回后同一条路径上的不可达语句报错 |
| 空语句 | `pass`；无执行动作，也不产生独立节点 |

进入图时可用其形参。每条分支独立跟踪变量对应的赋值；分支合流后，变量必须在**所有还能继续的分支**上来自同一个入口或同一条赋值。以下代码即使在 CPython 能运行，合流处仍报 `unknown variable score`：

```python
import brain as br
from brain.std import normalize


@br.decision_graph
def choose(left: bool, first: float, second: float) -> float:
    if left:
        score = normalize(first)
    else:
        score = normalize(second)
    return score
```

可以在两路分别 `return normalize(...)`，也可提前保留同一个数据源或把选择封装成一个节点。若一路已经返回，只有另一条继续执行的路径参与合流。例如 `if not visible: return "Search"` 之后仍能使用入口的 `distance`。

循环、异常处理、`with`、`match`、推导式、链式比较、`and/or`、算术、属性访问、嵌套调用、动态派发、解包、一般赋值和 `raise` 都不属于图体。把它们封装进节点；例如先写 `distance = distance_2d(x, y)` 再比较 `distance < 0.65`。单次比较的静态投影验证两侧各自可读，不能保证任意类型组合都能在 Python 比较；写可移植的图时用同类型操作数或 `int`／`float` 的组合。

## 流程节点、角色和标准库

| 画布结构 | 来源 | 含义 |
| --- | --- | --- |
| `Entry` | 图的签名 | 唯一入口，提供参数数据端口和 `next` 执行出口 |
| `Call` | 调用注册节点 | 绑定实参，按执行线调用，返回非 `None` 时提供 `result` |
| `Graph` | 调用同文件子图 | 运行一个子图，返回后继续外层流程。可进入该图查看细节 |
| `Branch` | `if` 或 `elif` | 有 `true` 和 `false` 执行出口；若条件是一次调用，投影额外产生该调用并连接其结果 |
| `Return` | `return` | 结束当前图，按需提供返回值，不再沿执行线前进 |

执行线表示调用、分支和返回所处的路径，数据线表示某一次赋值或入口值。移动节点不改变两者的语义。调用节点 ID 为 `call:<行号>`，分支和返回分别使用 `branch:<行号>`、`return:<行号>`；行号随源码变化，不适合作为长期 ID。

`role` 描述节点用途，与业务分组 `category` 独立。`function`（默认）、`pure`、`condition`、`scorer` 可作为数据线变换候选，仍需首端口和返回类型兼容、其余输入有默认值、无调用环。`condition` 必须返回 `bool`；`scorer` 必须返回 `int` 或 `float`。`stateful`、`inference`、`task`、`command`、`debug` 需显式编排。角色不会自动实现纯度检查、缓存、调度、状态生命周期或执行隔离。

下面是 `brain.std` 的全部节点。表内 `f` 表示 `float`，数值输入除特别注明均为 `float`。节点用显式传入的值计算，可供 Python 和原生图共用。

| 节点签名 | 角色 | 语义及边界 |
| --- | --- | --- |
| `clamp(value, lower=0.0, upper=1.0) -> f` | `pure` | 将值限制在闭区间；下界大于上界时报错 |
| `lerp(start, end=1.0, amount=0.5) -> f` | `pure` | 从 `start` 到 `end` 线性插值；`amount` 必须在 `[0, 1]` |
| `normalize(value, lower=0.0, upper=1.0) -> f` | `pure` | 映射到 `[0, 1]`，区间外饱和；零跨度返回 `0.0`，下界大于上界时报错 |
| `distance_2d(x, y=0.0, target_x=0.0, target_y=0.0) -> f` | `pure` | 二维欧氏距离；点和目标须使用同坐标系和单位，距离溢出时报错 |
| `interval_elapsed(now, since=0.0, interval=1.0) -> bool` | `condition` | 使用传入的秒时间戳，`now >= since` 且间隔已到才返回真；负间隔报错，不读系统时钟 |
| `response_curve(value, exponent=2.0) -> f` | `scorer` | 将输入限制到 `[0, 1]` 后求幂；指数不能为负，`0**0` 得 `1.0` |
| `weighted_sum(first, second=0.0, first_weight=1.0, second_weight=1.0) -> f` | `scorer` | 两项加权之和；权重与分数可为负，非有限结果报错 |
| `argmax(first, second=0.0) -> int` | `pure` | 返回较大分数的下标 `0` 或 `1`，平局选 `0` |

标准节点拒绝非有限输入，Python 抛 `ValueError`，原生端抛 `std::invalid_argument`。球权、裁判规则、技能和执行器属于项目节点；Brain 核心没有默认的球员策略。

## 运行同一个最小图

从 Studio 仓库根目录操作，或先在 Python 3.10+ 环境安装 SDK。把下面的完整文件保存为 `lane_policy.py`：

```python
import brain as br
from brain.std import normalize, response_curve


@br.decision_graph(label="Choose lane action")
def choose(clearance: float) -> str:
    space = normalize(clearance, upper=2.0)
    score: float = response_curve(space)
    if score >= 0.25:
        return "Advance"
    return "Wait"


@br.behavior_graph
def lane_policy(clearance: float, *, visible: bool = True) -> str:
    if not visible:
        return "Search"
    return choose(clearance)


if __name__ == "__main__":
    assert lane_policy(1.4) == "Advance"
    assert lane_policy(0.2) == "Wait"
    assert lane_policy(1.4, visible=False) == "Search"
```

`python3 lane_policy.py` 直接执行三个断言。用 SDK 验证同一份源码能投影成两张图：

```sh
python3 - <<'PY'
from pathlib import Path
from brain.source import inspect_source

model = inspect_source(Path("lane_policy.py").read_text(encoding="utf-8"))
assert not model["diagnostics"], model["diagnostics"]
assert model["entry"] == "lane_policy"
print([graph["id"] for graph in model["graphs"]])
PY
```

在 IDE 中打开 `lane_policy` 的源码蓝图，选择 **Offline** 并给出以下输入。每个对象是一次调用，帧从 0 编号，结果依次为 `Advance`、`Wait`、`Search`。第三帧只走可见性分支，不调用 `choose`。IDE 的调用事件还会显示应用后的默认实参，如 `response_curve` 的 `exponent=2.0`。

```json
[{"clearance":1.4},{"clearance":0.2},{"clearance":1.4,"visible":false}]
```

Offline 接受单个对象或 1–1024 个对象的数组，执行第一帧前校验整批入口。缺少必填项、重复字段、多余字段、`null`、容器和类型不合适的值都报错；整数可转换为浮点输入。IDE 的输入文本上限为 60,000 字节。Offline 会运行用户的模块和装饰节点，应在受信任的本地项目中启动。保存源码不会让已在运行的宿主热更新。

### 原生编译

上例使用可编译的标准节点，可以直接生成 C++17 头文件：

```sh
python3 -m brain.native lane_policy.py --output lane_policy.hpp
```

将下例保存为 `lane_demo.cpp`，运行 `c++ -std=c++17 lane_demo.cpp -o lane_demo && ./lane_demo`。三个断言与 Python 示例相同。

```cpp
#include <cassert>
#include "lane_policy.hpp"

int main() {
    using brain::graphs::lane_policy;
    assert(lane_policy(1.4) == "Advance");
    assert(lane_policy(0.2) == "Wait");
    assert(lane_policy(1.4, false) == "Search");
}
```

下面的附加规则适用于原生生成。生成成功后还要实际用 C++ 编译、链接和运行验证。

| 范围 | 原生规则 |
| --- | --- |
| 入口和返回值 | `bool` → `bool`，`int` → `std::int32_t`，`float` → `double`，`str` → `std::string_view`。原生整数字面量须在 int32 范围内，字符串字面量不能含 NUL，宿主负责传入字符串的生存期。不支持 `-> None`。`dict` 只能作为下述扁平记录返回 |
| 形参和局部值 | 可选参数必须排到必填参数之后。局部值只支持标量，同名赋值须保持类型；比较要求同类型或两侧均为 `int`／`float`。生成的 C++ 接口按形参顺序传参，没有 Python 关键字调用语法 |
| 名称 | 函数名、参数名、变量名和记录字段名用以 ASCII 字母开头的字母、数字及下划线；避开 `__`、C++ 保留关键字和生成器的 `policy_identity` 函数名 |
| 扁平记录 | Python 节点的 `-> dict` 体可返回单个非空字典，如 `return {"action": action, "forced": False}`。字段名须唯一，值为标量形参或字面量；生成 `struct`。返回记录的图在所有路径上直接调用同一构造器或返回同一构造器的子图，不能把记录存入原生局部变量 |
| Python 范围守卫 | 标量 Python 节点体可写固定形态：`if not 0.0 <= distance <= 10.0:`，分支中只 `raise ValueError("distance guard")`，随后 `return distance`。比较用数值形参或字面量；返回同标注的一个形参。一般 Python 节点体不能翻译，须改用已注册的 C++ 函数 |
| C++ 节点 | 编译时读取 SDK 生成的 `.pyi` 签名；可重复传 `--include node/cpp/xxx.h` 来提供 `brain::graph_nodes` 中的实现声明，宿主负责提供定义。C++ 节点 ABI 的端口仅支持 `bool`、`int`、`float`；图本身另支持字符串和扁平记录 |

生成器处理本文件的所有 Brain 声明和实际导入的节点，包括未被入口调用的声明。只用于 Python 的节点可以放入另一个不被原生图导入的模块。输出须为 `.h` 或 `.hpp`，不会覆盖手写头文件。

默认模式生成适用的浮点有限性、范围、选项及原生节点浮点返回检查。`--native-contract` 让既有 C++ 宿主按自己的输入、返回值及哨兵约定调用，省去默认包装检查，不会关闭标准节点和范围守卫本身的检查。`--trace-branches` 生成到宿主 `brain::graph_trace::branch(...)` 的调用；选用后须链接实现。生成头文件还记录策略身份，关联图源码、所导入的签名、编译器及生成模式；它不验证完整仿真、依赖与模型的一致性。

## 编辑、轨迹和诊断

- `inspect_source(text, bindings=..., project_nodes=...)` 返回 `graphs`、`catalog`、`entry` 和 `diagnostics`。`bindings` 按导入模块名提供源码或签名，`project_nodes` 可提供待插入的共享节点。默认入口取第一张 `Behavior` 图，没有时取第一张图。投影失败时 `graphs` 和 `catalog` 为空，应先修正诊断。
- `edit_source(text, edit, ...)` 对那份源码快照应用一次编辑并重新检查，失败抛 `ValueError`。替换调用必须兼容类别、角色、输入名、类型、顺序及位置参数数目和返回类型；插入、换线还要求数据源在当前位置可用。多行值、共享节点的默认值，以及 `if` 和 `elif` 之间的插入等有写回限制。详见[静态子集的编辑契约](../specification/python-graph-subset.md#编辑契约)。
- Python 使用 `with br.trace() as events:` 捕获一次或少量调用，再用 `br.trace_file(__file__, events, result)` 导出，保留原始 `events` 对象。它记录真正调用的入口、实参、返回值或异常，普通 Python 轨迹不单独记录每个 `Branch` 和 `Return`。源码或绑定变更后需重启并重录。见[轨迹格式](../sdk/trace.md)与[各后端运行入口](../source-runtime.md)。

| 现象 | 首先检查 |
| --- | --- |
| `expected a direct call to a decorated function`、`unknown call …` | 把表达式、未注册函数或 `obj.method()` 迁入节点体；在图里按目录名称调用，并核对导入 |
| `missing argument …`、`unknown or duplicate keyword` | 核对被调用函数的签名、关键字及默认值；不要用 `*args` 展开 |
| `unknown variable …` | 检查拼写及分支合流处是否存在唯一可追溯的值 |
| `expected …, found …`、`Expected …`、`wrong return type` | 检查端口与标注；需要转换时用节点显式实现 |
| `missing return path`、`unreachable statement` | 给每个需要值的出口补 `return`，或清除已返回路径上的后续代码 |
| `Recursive Brain calls` | 拆开循环依赖，交由宿主 tick 或节点内的 Python 逻辑管理重复工作 |
| `.pyi` 可浏览但 Offline 报绑定缺失或版本不符 | 生成本机 `.py` 与动态库，核对 `.pyi`，然后重启运行进程 |
| `unsupported native …` 或生成器提示范围守卫／记录构造 | 检查原生层限制；静态投影成功不能让任意 Python 节点变成 C++ |

实现入口：[声明](../../brain/_definitions.py)、[投影](../../brain/_projection.py)、[离线输入](../../adapters/runtime/inputs.py)、[原生生成](../../brain/native.py)、[标准节点](../../brain/std.py)。回归检查可在仓库根目录运行 `npm run test:source`。
