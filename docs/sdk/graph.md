# Graph 编排

**Implemented：** Python 图投影和 BehaviorTree.CPP XML 适配。**Experimental：** Python 图的局部可视化回写限于[受支持的静态子集](../specification/python-graph-subset.md)。Python 源码和 BT XML 分别是各自的主文档。

| 用途 | 源码入口 |
| --- | --- |
| 行为入口、组合流程 | `@br.behavior_graph` |
| 决策、Utility（例如比较分数后选动作） | `@br.decision_graph` |
| 组织技能内的调用 | `@br.skill_graph` |
| BehaviorTree.CPP 树 | `.xml` |

三个装饰器区分图的用途和显示类别；执行遵循 Python 的调用、分支与返回语义。Utility 的评分和选择由你的函数实现。

旧图的 `pilot=True` 仍可编辑和离线运行，返回标注仍须为 `str` 或 `dict`。Studio 已退役
整图 MuJoCo Pilot；[运行指南](../source-runtime.md#python-参数)说明现有的运行入口。

将以下示例放在 `striker_choice.py`，在仓库根目录或装好 SDK 的环境中运行 `python3 striker_choice.py`。

```python
import brain as br


@br.node
def shoot_score(distance: float) -> float:
    return max(0.0, 1.0 - distance)


@br.decision_graph
def choose_action(distance: float) -> str:
    score = shoot_score(distance)
    if score >= 0.5:
        return "Shoot"
    return "Chase"


@br.behavior_graph
def striker(distance: float, visible: bool) -> str:
    if not visible:
        return "Search"
    return choose_action(distance)


if __name__ == "__main__":
    assert striker(0.25, True) == "Shoot"
    assert striker(0.75, True) == "Chase"
    assert striker(0.25, False) == "Search"
```

在 IDE 打开源码蓝图，选择 `striker`，再进入 `choose_action`。执行线表示调用和分支的先后，数据线表示一次具体赋值或图入口提供的值。移动画布节点不改变程序。可从比较节点修改 `0.5`，保存后重新运行原程序。显式实参和节点默认值的区别见[参数](parameter.md)；实际执行结果见[轨迹](trace.md)。

如果把 `score = shoot_score(distance)` 改为 `score = max(0.0, 1.0 - distance)`，Python 仍可运行，但该图的静态投影会拒绝对未注册函数的调用。将这类计算放进 [Node](node.md)，图继续负责组织调用。

将策略放在 `graph/striker_choice.py`，就可以把 `shoot_score` 移到 `node/scoring.py`，
并用 `from node.scoring import shoot_score` 在多张图里调用。多个 C++ 库可以用相同方式导入，
例如 `from node.football_nodes import can_shoot`。仍可用 `from football_nodes import can_shoot`
引入图同目录的 [SDK 生成绑定](../specification/cpp-node-registration.md)。
Offline 图由 CPython 执行；C++ 节点调用本机动态库。导入的节点默认值在图里只读，
显式实参仍可编辑。要把策略编译进 C++ 进程，见[原生图限制](../native-graphs.md#sdk-与构建)。

BehaviorTree.CPP 的顺序和条件留在它自己的 XML：

```xml
<root BTCPP_format="4" main_tree_to_execute="Striker">
  <BehaviorTree ID="Striker">
    <Sequence>
      <BallVisible/>
      <Chase target="{ball}"/>
    </Sequence>
  </BehaviorTree>
</root>
```

Studio 可以静态打开这份 XML，展示顺序并修改已有属性或同级节点顺序。`BallVisible`、`Chase` 及其端口须由使用这棵树的 BehaviorTree.CPP 应用提供；预览不会启动树。见[源码蓝图：接入原项目](../source-blueprints.md#3-接入原项目)与[C++ 节点注册](../specification/cpp-node-registration.md)。

验证：`npm run test:source`。
