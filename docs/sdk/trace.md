# 录制与回放 Python Trace

**Implemented。** `br.trace()` 显式采集本次 Python 执行中的装饰器调用；IDE 回放读取文件。需要比较修改前后的行为时，保存源码后再运行一次，并分别保留对应源码和轨迹。

将以下示例放在 `trace_demo.py`，运行 `python3 trace_demo.py > trace.json`。在 IDE 打开同一份 `trace_demo.py` 的源码蓝图，点「回放」并选择 `trace.json`。

```python
import json
from pathlib import Path

import brain as br


@br.node
def can_shoot(distance: float, radius: float = 0.65) -> bool:
    return distance <= radius


@br.decision_graph
def decide(distance: float) -> str:
    if can_shoot(distance):
        return "Shoot"
    return "Chase"


if __name__ == "__main__":
    source = Path(__file__).read_bytes()
    with br.trace() as events:
        result = decide(1.2)
    print(json.dumps(br.trace_record(source, events, result), allow_nan=False, indent=2))
```

`br.trace_record(source, events, result)` 返回 `{sourceHash, events, result}`。摘要使用移除开头 BOM 后的 UTF-8 内容，保留换行；优先使用 `Path.read_bytes()`，避免文本读取改写换行。`can_shoot` 事件会显示 `distance=1.2`、应用后的 `radius=0.65` 和返回值 `False`。修改源码，例如将 `0.65` 改成 `1.5`，再加载旧轨迹，IDE 会提示摘要不匹配。重新运行会生成结果为 `Shoot` 的新轨迹。

图使用共享节点时，用 `br.trace_file(__file__, events, result)` 将图本身和实际导入的
Python 节点源码、C++ 运行绑定 `.py` 一起纳入摘要。未导入的项目节点和静态 `.pyi` 不进入
Python 轨迹摘要。已持有源码字节时，可显式传 `br.trace_record(source, events, result, bindings=...)`，
例如 `{"node.scoring": Path("node/scoring.py").read_bytes()}`；键必须与 import 的模块名一致，
路径以进程工作目录为准。旧同目录的 C++ 绑定则用键 `football_nodes`。

把 `br.trace()` 返回的原始 `events` 直接传给 `trace_file`，它能检查已执行的图和节点
在载入时记录的版本。转成普通列表或 JSON 会丢失版本信息。修改图、共享节点或重建绑定后
要重新启动应用并录制。`trace_record` 信任调用者提供的字节，不验证当前进程、模型或其他依赖。

- 事件按进入调用的顺序排列。图记录 `entry`；从图调用的装饰函数记录 `call:<行号>`，调用子图还会记录子图自己的 `entry`。输入在调用前快照，输出在返回时快照。被记录的普通异常写入异常类名后继续抛出；要写出失败轨迹，宿主须显式捕获并完成导出。
- 不单独录制分支、返回语句、未装饰的函数或节点体内的中间变量；单独执行 Node 也没有图调用位置。IDE 只能在对应源码中定位已记录的事件。
- 快照支持基本内置值，以及有界的列表、元组和字符串键字典。深层结构、超范围整数、非有限浮点数和自定义对象会截断或用占位字符串表示；不会调用自定义对象的复制或显示钩子。
- IDE 将 Python 轨迹作为一个 JSON 对象读取，单条不超过 1 MiB、最多 256 个事件。`trace()` 在内存累积事件，不会替你限量或落盘；录制窗口宜限定为一次决策或短小的复现实验。

Booster、ROS 2 和 T2 的观测文件有各自的格式与运行边界，见[源码蓝图](../source-blueprints.md#3-接入原项目)。SDK 正例见[完整前锋示例](../../vscode/examples/python-source/striker.py)。

验证：`python3 -B -m unittest discover -s test -p source_test.py`；宿主格式校验：`node --test test/source_trace.test.mjs`。
