# 参数与默认值

**Implemented。** `br.param()` 提供可视化编辑提示，并检查提示本身是否合法。它不是运行时参数容器。图和节点仍用普通 Python 参数传值。

```python
import brain as br


@br.node(params={
    "radius": br.param(label="Control range", min=0.1, max=4.0, step=0.05, unit="m"),
})
def close_enough(distance: float, *, radius: float = 0.65) -> bool:
    return distance <= radius


@br.decision_graph
def by_default(distance: float) -> bool:
    return close_enough(distance)


@br.decision_graph
def explicit(distance: float) -> bool:
    return close_enough(distance, radius=1.5)


if __name__ == "__main__":
    assert not by_default(1.0)
    assert explicit(1.0)
    assert close_enough(7.0, radius=8.0)
```

最后一个断言表明：Python 调用本身仍接受 `radius=8.0`；把 `8.0` 写进被投影的图调用或节点默认值，则会因超出 `max=4.0` 被静态检查拒绝。

| 位置 | IDE 行为 | 保存后的影响 |
| --- | --- | --- |
| `close_enough` 的 `radius: float = 0.65` | 在节点库编辑定义 | 下次启动程序，未传 `radius` 的调用使用新默认值 |
| `by_default` 中省略 `radius` | 只读显示 `0.65` | 由定义提供；也可以在源码中显式传参 |
| `explicit` 中的 `radius=1.5` | 在调用处编辑 | 只改这一处调用 |
| 图内显式传入变量 | 显示数据接线 | 可换成当前作用域内的兼容来源；不能作为字面常量编辑 |

`params` 的键必须是函数参数名。在受投影的源码中，提示用 `br.param(...)` 或字面字典书写。`label` 与 `unit` 用于显示；`min`、`max` 限定范围；`choices` 是允许值的非空列表或元组；`step` 必须为正，用于编辑控件，静态验证不要求值是步长的整数倍。

可编辑字面量为 `str`、`bool`、`int`、`float`。浮点数必须有限，整数须满足 `abs(value) < 2**53`。类型须匹配，允许 `int` 接到 `float`，`bool` 不充当整数；范围提示适用于数值参数。写成 `radius=math.sqrt(2)` 不是静态字面量，不能用于图调用或可投影的默认值。来自变量的数据不会按提示在运行时检查；需要约束执行数据时，在节点实现中检查。

完整规则见[静态子集](../specification/python-graph-subset.md)，调用实参和默认值均可在[轨迹](trace.md)中查看。

[C++ 节点](../specification/cpp-node-registration.md)的生成绑定还会在运行时校验类型与范围。它的默认值来自 `brain::param` 注册，不能在图中修改定义；选中调用节点，可修改显式传入的字面量。

验证：`python3 -B -m unittest discover -s test -p source_test.py`。
