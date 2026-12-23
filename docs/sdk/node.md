# Python Node

**Implemented。** `@br.node` 把 Python 函数的签名和元数据提供给节点库；调用仍执行原函数。一个文件只定义节点、不定义图，也能在源码蓝图里查看节点及其参数。

仓库根目录使用 Python 3.10+。可从根目录直接运行示例，也可在虚拟环境中执行 `python3 -m pip install -e .` 后从自己的工程运行。

```python
import brain as br


@br.node(category="Perception", label="Average distance")
def average_distance(a: float, b: float, c: float) -> float:
    total = 0.0
    for distance in (a, b, c):
        total += distance
    return total / 3


if __name__ == "__main__":
    assert average_distance(0.5, 1.0, 1.5) == 1.0
```

用 `python3 average_distance.py` 执行断言；也可在 IDE 打开该文件的源码蓝图，在 `Perception` 分类看到 `Average distance`。

- 参数名是数据输入端口，返回类型对应单个 `result` 端口；普通参数和仅限关键字参数均可使用。`category` 用于节点库分类，`label` 用于显示，`params` 描述[可调参数](parameter.md)。
- 静态入口只接受模块顶层、带一个 Brain 装饰器的同步函数。输入与返回值须标注类型；位置限定参数、`*args`、`**kwargs`、名为 `next` 的输入不支持投影。例如，把签名写成 `def average_distance(a, b, c):` 后，Python 仍可执行，但源码蓝图会报缺少类型标注。
- 上面的循环属于节点实现。静态检查不会执行它，也不会展开它来生成子图。常规计算、第三方库调用以及需要宿主环境的行为可以放在节点体，仍由你启动的 Python 程序负责执行。
- 类型标注帮助投影和编辑器检查接线，装饰器不会在运行时强制参数类型。

用 [Graph](graph.md) 编排节点，用 [Trace](trace.md) 看实际调用。原生节点请参阅 [C++ 节点注册](../specification/cpp-node-registration.md)，不会从 Python 节点自动生成 C++。

验证：`python3 -B -m unittest discover -s test -p source_test.py`。
