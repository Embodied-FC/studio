# Task：跨帧动作

**Proposed。** Task 是给跨多个 tick 的动作管理生命周期的设计方向。当前 Python SDK 没有通用 Task 类型、调度器或取消 API。以下状态和动作是设计约定，不能作为可调用的 SDK 接口。

## 现在怎么做

用 [Graph](graph.md) 选择意图，用 [Node](node.md) 封装一次调用。追球、对准和踢球等持续动作交给应用已有的技能执行器；由应用负责每帧更新、动作互斥、超时和停止。Python 函数返回 `"Chase"` 只表示选择了追球。

- 使用 BehaviorTree.CPP 时，动作放在已有的应用任务里，Studio 可静态查看 [BT XML](../../vscode/examples/python-source/tree.xml)，并回放宿主实际记录的叶状态。
- [MuJoCo 源码调试](../source-runtime.md)可显示仿真请求和回执；`running` 不代表已经触球。
- 用 [Trace](trace.md) 核对 Python 选择、输入和返回；需要确认任务或物理结果时，查实际执行器和观测记录。

## 建议的生命周期

```mermaid
stateDiagram-v2
    [*] --> Requested: 选中追球，提出请求
    Requested --> Running: 执行器接受
    Requested --> Failed: 拒绝
    Requested --> Cancelling: 取消尚未确认的请求
    Running --> Succeeded: 达到动作目标
    Running --> Failed: 执行器确认失败
    Running --> Cancelling: 裁判停赛或切换动作
    Cancelling --> Cancelled: 停止并释放资源
    Cancelling --> Succeeded: 完成先于取消生效
    Cancelling --> Failed: 失败先于取消生效
```

例如，第一次选择追球时提交请求，下一帧仍选追球则观察同一实例的进展。若裁判停止比赛，就通知执行器取消，并等待实际停止的回执。「已请求取消」与「已停止」是两个事实。超时也不能证明动作已经结束；应用仍需按自己的控制协议处理并记录未确认的停止。

同一实例需要能关联会话、球员和请求，避免把旧回执记到新请求上。重复取消应可安全处理；完成与取消竞争时由执行器确认最终结果，每个实例只确认一个终态。持有运动资源时，由应用决定何时释放和何时接管；关闭录制、拖动回放或调试视图断开都不表达取消意图。

未来的任务轨迹应把**决策、提交、接收、停止和物理效果**分开。例如「追球已取消」「机器人已停止」「球从未被碰到」需要分别有证据。
