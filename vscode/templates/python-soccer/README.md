# Python 足球示例

`striker.py` 演示行为、决策及技能图，`utility.py` 演示如何给传球机会计算分数。
`tree.xml` 是用来浏览结构的 BehaviorTree.CPP 样例。

打开 `striker.py` 的源码蓝图并选择 `striker`，在 Offline 输入框填入：

```json
[{"ball_x":0.3,"ball_y":0.2,"visible":true},{"ball_x":2,"ball_y":0,"visible":true},{"ball_x":0,"ball_y":0,"visible":false}]
```

会依次得到 `Shoot`、`Chase`、`Search` 三个返回值。这个示例不连接机器人。
