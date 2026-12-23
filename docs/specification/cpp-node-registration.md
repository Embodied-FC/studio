# C++ 函数注册与 Python 调用

**SDK 0.8.0，节点 ABI v1。** 算法是普通 C++17 函数，注册声明提供端口名和参数提示。图的赋值、分支和连线只写在 Python 中。Studio 不解析 C++ 函数体，也不需要一份手写的 Python 实现或 JSON 图。

旧 `BRAIN_NODE` 默认为 `function`。可改用下面的 `BRAIN_NODE_ROLE`，在重新构建并生成绑定后，Studio 通过可选的 `brain_node_roles_v1` 表识别[节点角色](../native-graphs.md#节点类型与标准库)。

## 从射门判断开始

在 VS Code 或 Booster Studio 的受信任本地工作区运行 `EFC Studio: 创建示例工程`，选 `cpp-source`。检查并排打开的 [football.cpp](../../vscode/examples/cpp-source/football.cpp) 和 [decision.py](../../vscode/examples/cpp-source/decision.py)。下例只取其中一个节点：

```cpp
#include <brain/node.hpp>

bool can_shoot(double distance, double radius) {
    return distance <= radius;
}

BRAIN_NODE_LIBRARY(
    BRAIN_NODE_ROLE(can_shoot, brain::role::condition, "Decision", "In shooting range",
               brain::input("distance"), brain::param("radius", 0.65, 0.1, 4.0, 0.05, "m"))
)
```

```python
import brain as br
from football_nodes import can_shoot

@br.decision_graph
def decide(distance: float) -> str:
    if can_shoot(distance, radius=0.65):
        return "Shoot"
    return "Chase"
```

本地开发需要 Python 3.10+ 和支持 C++17 的 `c++`，目前构建命令面向 macOS、Linux。扩展不向工作区安装 SDK。在虚拟环境中，从 EFC Studio 仓库根目录安装后，进入刚创建的示例目录：

```sh
python3 -m pip install -e .
cd /path/to/efc-studio-cpp-source
python3 -m brain.cpp build football.cpp
python3 decision.py > before.json
```

**构建会加载动态库并执行库初始化，只对可信代码执行。** 可用 `CXX` 指定编译器可执行文件路径，`python3 -m brain.cpp include` 输出 SDK 头文件目录。`build` 编译一个源文件，不接管已有的 CMake 工程。仓库自带的完整示例还导入单输入的 `add_margin`，并在脚本入口录制一次调用。

1. 右键 `decision.py` 打开源码蓝图。在节点库搜索 `C++` 或 `football_nodes`，点图中的 `In shooting range`。回放 `before.json`，`distance=1.2`、`radius=0.65`，返回 `false`，帧结果 `Chase`。
2. 把该调用的 `radius` 改成 `1.5`，保存。检查差异：只有 `decision.py` 的一个字面量变动。运行 `python3 decision.py > after.json` 并回放，返回 `true`，帧结果 `Shoot`。不需要重新编译。
3. 如要改变所有未显式传参的调用，改 C++ 注册里的默认值，重新构建并重启应用。图中写明 `radius=1.5` 的调用仍然使用 `1.5`。改算法实现也要重新构建。

## 接入已有的 CMake 工程

让原工程生成导出 `brain_nodes_v1` 的共享库，再从本机 SDK 生成绑定。macOS 使用 `.dylib`，Linux 使用 `.so`：

```sh
python3 -m brain.cpp stub /path/to/build/t2.dylib --output /path/to/project/node/t2_nodes.pyi
python3 -m brain.cpp bind /path/to/build/t2.dylib --output /path/to/project/node/t2_nodes.py
```

Python 中也可调用 `from brain.cpp import bind`，用 `bind(library, output)` 获得生成的绑定路径。输出目录需已存在，文件名需是以 `_nodes.py` 结尾的 ASCII 模块名。命令校验节点注册，在输出目录发布带内容指纹的库副本，然后原子替换生成的绑定；同名手写 Python 文件不会被覆盖，原库也不会被移动。重新绑定同一版本会复用已发布的库。原工程仍负责动态依赖，输出目录里的库副本也必须能找到它们。

`stub` 和 `bind` 都会加载共享库并执行初始化，只对可信的本地库运行。`stub` 生成可提交的
静态签名。构建新版本后重新生成签名和绑定、重启 Python 应用；`graph/` 中的源码用
`from node.t2_nodes import <已注册函数>` 导入。同一图可显式导入多个库，原生编译可重复传 `--include`。

## 注册契约

| 声明 | 含义 |
| --- | --- |
| `BRAIN_NODE_LIBRARY(...)` | 每个库一处，至少一个节点。导出 `brain_nodes_v1`。 |
| `BRAIN_NODE(fn, category, label, ...)` | 函数名作为导入名，后接两个 UTF-8 字符串和按签名顺序排列的描述符。零参数函数只写前三项。 |
| `brain::input(name)` | 必填数据输入。类型来自 C++ 签名，不解析形参名。 |
| `brain::param(name, value, min, max, step, unit)` | Python 绑定的可选参数；单位可省略。必填端口写在可选参数之前。范围含两端，步长为正。C++ 函数本身无需写默认实参。 |

输入与单个返回值均按值传递，支持 `bool`、32 位 `int`、`float`、`double` 和 `noexcept` 普通函数。端口数和类型不匹配在编译期拒绝。`float`、`double` 均投影成 Python `float`；`int` 输入不接受布尔值；布尔参数用 `0/1`、范围 `[0, 1]`、步长 `1`。动态库接口用 `double` 数组运输标量。生成绑定会检查输入类型、数值和参数范围；直接调用普通 C++ 函数不会自动继承参数范围检查。`step` 是编辑提示，不是量化规则。

文件主名、函数名和端口名使用简单的 ASCII 标识符，避开 Python 关键字、`next`、内置类型名和绑定保留名。函数名在库内唯一，端口名在函数内唯一。没有重载解析、成员函数、引用、指针、字符串、数组、`void` 或对象所有权协议。现有复杂算法用一个小的自由函数适配，别把大张量拆成几百个端口。C++ 抛出的普通异常会转成 `RuntimeError`；无效数值或非有限返回会报错。进程崩溃、越界、阻塞及 `noexcept` 违约不在这层保护范围。

## 文件归属与版本

```mermaid
flowchart LR
    C["football.cpp 注册与实现"] -->|手动 build| L["带 SHA-256 的动态库"]
    L -->|读取注册表| B["football_nodes.py 生成签名"]
    P["decision.py 唯一图源码"] -->|静态解析| E["Studio"]
    B -->|只读签名| E
    E -->|局部写回| P
    P -->|启动应用| R["Python 调用原生函数"]
    B --> R
    L --> R
    R -->|trace_file| T["实际执行记录"]
    T --> E
```

- 版本控制维护 `.cpp` 和图 `.py`。`football_nodes.py` 与 `football_nodes.<sha256>.dylib` 或 `.so` 是本机产物，建议在项目中忽略。先生成带摘要的库，最后替换绑定；拒绝覆盖同名手写 Python 文件。旧库可能仍在使用，停掉相关进程后再清理。
- 顶层只导入需要的节点。`graph/` 中用 `from node.football_nodes import can_shoot` 访问相邻的
  `node/`；旧的 `from football_nodes import can_shoot` 继续查图的同目录。编辑器不沿
  `sys.path` 搜索，不解析相对导入、别名、星号或嵌套绑定。没有本机库时 `.pyi` 仍可用于投影；
  **成功显示不代表能运行**。
- 宿主只读本地受信任工作区内的常规文件，不接受绑定符号链接。每图最多 16 个模块，单文件不超过 512 KiB，合计不超过 2 MiB。文件被替换或有未保存的修改时，等待刷新或恢复生成文件再编辑。
- 在运行入口用 `with br.trace() as events:` 取得实际调用，再用 `br.trace_file(__file__, events, result)` 导出。同一个 JSON 摘要覆盖图源码与按模块名排序的绑定文本，后者包含库指纹。旧绑定、被替换的库或未重启的进程可能被拒绝。先核对版本、重新构建、清除对应模块的过期字节码并重启。不要把轨迹改写成新摘要。
- 摘要不覆盖未构建的 `.cpp`、外部模型、系统库、传感器或环境配置，也不是签名认证。部署时由应用保留这些依赖的版本。单图运行由 Python 解释器执行；跨语言调用包含参数检查、转换和分配，不保证硬实时。

实现：[单头文件](../../brain/include/brain/node.hpp) · [构建器](../../brain/cpp.py) · [调用桥](../../brain/_native.py) · [静态语法](python-graph-subset.md) · [轨迹](../sdk/trace.md)。
验收：`python3 -B -m unittest discover -s test -p cpp_source_test.py`。桌面端见[开发验证](../source-blueprints.md#4-开发验证)。
