# 源码蓝图运行与调试

在 VS Code 或 Booster Studio **打开受信任的本地项目文件夹**，右键 `.py` 或 `.xml`，选
`EFC Studio: 打开源码蓝图`。选中要观察的图，保存源码和绑定，顶部选择目标，然后点「启动调试」
或「附加进程」。目标旁的信息按钮列出当前入口可用的能力。
新版 T2 中也可以从 XML 双击进入对应的 Python 策略。卡片的「跳转到源码」查看定义；
改当前调用用工具栏「查看源码」。单独运行 Python 与重新编译整棵树的区别见[源码图到比赛程序](native-graphs.md)。

## 先跑三帧

用 `EFC Studio: 创建示例工程` 创建 `python-source`，在 `striker.py` 选 `striker`。
选择 `Offline`，把下面的连续帧数组填入输入框，确认执行本机源码：

```json
[{"ball_x":0.3,"ball_y":0.2,"visible":true},{"ball_x":2,"ball_y":0,"visible":true},{"ball_x":0,"ball_y":0,"visible":false}]
```

使用示例默认阈值时，依次会看到 `Shoot`、`Chase`、`Search`。回到第 1 帧，选
`choose_action` 中的 `in_range`，查输入距离和返回值。帧号从 0 开始。也可以只填一个对象；
未显式传入的可选参数使用源码默认值，输入限制为 60 KB、1 至 1024 帧。

## 后端能力

| 目标 | 启动入口与观测 | 控制范围 | 调试与暂停 |
| --- | --- | --- | --- |
| Offline | Python 装饰器图的手动输入，或 T2 原生 `brain_replay` 的原始输入带 | 无设备适配器。T2 重放捕获输出，Python 是本机程序，不是沙箱 | Python 调用、实参、返回值或原生叶事件。可冻结视图 |
| RoboVerse | T2 XML 与已编译 Python 策略的原生比赛轨迹，可另接只读仿真真值 | 部署 Brain 应用到本机模拟器席位，或附加已有的 Fleet | 原生节点状态和已记录分支。冻结不暂停比赛 |
| Booster | 官方 3v3 工程的 `src/player.py`，实际运行 `Player.attack`，输入虚拟传感器帧 | Linux 容器只读挂载、无网络、空动作后端；不是完整比赛模拟器 | 观察真实分支与动作调用。暂停帧是输入，不是调试断点 |
| ROS 2 | 已选图的 `/brain_studio/trace` 消息 | 只订阅，不启动机器人，不发送运动、模式或急停命令 | 实时节点事件，未提供摘要时标为未核验。冻结不影响发布者 |

RoboVerse 附加到已有的 Fleet，其余目标可附加到主动登记的匹配进程。跟随时保留最近 128 帧、最多 4 MiB，单条记录最多
1 MiB。冻结和单步查看的是已接收的记录，不是 Python/C++ 进程断点。停止自启会话会回收所启动的
进程及私有仿真；分离只关闭观测连接。隐藏或关闭蓝图、修改源码也会结束该视图的会话。
独立提交的训练作业不受影响。

## 运行自己的工程

所有设置均以 `brainStudio.` 开头。静态查看不导入工作区模块；启动会执行工作区代码、依赖和
编译好的原生模块，仅在信任对应代码、解释器、构建和仿真目录时确认启动。Studio 的单图运行
只加载显式导入的项目节点，不执行 `node/__init__.py`；它仍是本机 Python 进程。

- **T2 Python**：打开 `src/brain/src/graph/simple.py` 的 `NewDecide`，或
  `src/brain/src/graph/leaves.py` 的 `GoBackInField`。有原生节点的图须在
  `src/brain/src/node/` 生成所用模块的 `.py` 和当前平台的原生库；`.pyi` 可直接静态浏览。
  Offline 输入样例在 `src/brain/test/graphs/examples/<图名>.json`。
  `sourcePython` 指向 Python 3.10+。
  Python 图单独运行，不会替换正在运行的 C++ BT 叶。
- **T2 XML**：打开 `src/brain/src/behaviortree/subtrees/subtree_striker_play.xml`，选 `StrikerPlay`。
  运行的是引用它的 `game.xml / MainTree`，不是把子树当独立程序。`t2NativeRoot` 指向已构建的
  T2 工作区；必要时配置 `t2BtcppPrefix` 和 `rosPython`。Offline 选含 `ns`、`events` 的原始
  JSONL 输入带，不是 `teacher_*.jsonl` 输出。默认自主定位，只有录制条件需要时才启用
  `t2ReplayGroundTruth`。`t2Role` 默认 `auto`，`GoalKeeperPlay` 以 `goal_keeper` 运行，其他图
  使用 `striker`，可显式设为 `defender` 等角色。已有 teacher 用「回放」查看。
- **RoboVerse**：原生 T2 比赛使用 [RoboVerse 部署或附加](t2-runtime.md#roboverse)。使用
  模拟器生成的 `hardware_endpoints.json` 部署，或选择已开启追踪的 Fleet 目录附加。
- **Booster**：`containerEngine` 默认 macOS 用 `container`，其他系统用 `docker`，需要可用的
  Linux 容器服务和 `python:3.12-slim` 镜像。输入形如 `[[2.25,-4,false],[null,1.5,true]]`，
  每帧为球 x 或 null、2 号球员 x、是否暂停。Booster Studio 是 IDE 宿主，和此运行目标无关。
- **ROS 2**：指定已配置 `rclpy`、`std_msgs` 的 `rosPython`，让扩展宿主继承与生产者一致的
  ROS 环境和 `ROS_DOMAIN_ID`。订阅器等待生产者，不会从任意 ROS 话题推断执行路径。T2 没有
  内建该发布端；参见 [teacher 转发与跟随](t2-runtime.md#forward-teacher-telemetry-to-ros-2)
  的本机回环示例，默认域 94。先启动订阅，再启动转发。没有帧不代表机器人停下了。

## Python 参数

Offline 在执行第一帧前校验整批参数。传入 JSON 布尔值 `false`，不能传字符串 `"false"`。
重复字段、缺少必填值、额外参数、类型不匹配、超范围或无效选项均会报错。支持 `bool`、
`int`、`float`、`str` 标量；整数可作为浮点参数，但布尔值不能当整数。

旧版 Python 图的 `pilot=True` 仍可静态编辑和离线运行。Python 与 XML 的整图 MuJoCo
Pilot 调试已退役。原生 T2 比赛用 RoboVerse。

T2 帧由原生 recorder 采样，不保证覆盖每个决策 tick。扩展启动时用 `--studio-index` 检查
`game.xml` 和全部 include；例如主树 STOP 和前锋子树都有 `SetVelocity`，不能据注册名推断
执行了哪一个。此类记录显示为未定位，不会高亮错误节点。旧 teacher 缺少全局索引或源码摘要时，
只能按打开的文件和已观察到的 UID 做有限核对。

## 附加已有程序

另一个编辑器可以订阅 Studio 自启的同一程序。外部程序也可用 `brain.debug.DebugSession`
主动登记。例如在已安装 Python SDK 的示例工程目录中，把下面的程序作为单独的驱动运行，
在 `striker.py` 的 `striker` 图上选 `Offline` 和「附加进程」，选择对应 PID：

```python
from pathlib import Path
from time import sleep

import brain as br
from brain.debug import DebugSession
import striker

source = Path(striker.__file__)
identity = br.trace_record(source.read_bytes(), [], None)["sourceHash"]
with DebugSession("offline", "striker", identity) as session:
    for tick in range(300):
        with br.trace() as events:
            result = striker.striker(0.3 if tick % 2 else 2.0, 0.2, True)
        session.publish({**br.trace_file(source, events, result), "studioTick": tick})
        sleep(0.1)
```

这是同一用户、同一宿主上的只读订阅，不注入任意 PID。进程在 `~/.brain-studio/sessions`
登记目标、图名、源码摘要、PID、回环端口和临时令牌；POSIX 上目录须为 `0700`，记录为 `0600`。
令牌不应分享。图名、目标、摘要不符或进程已退出都不会列入选择器。摘要核对编辑源码及生成的
Python 绑定，不证明二进制、模型或整个工作区版本相同。附加从当前帧开始，不补历史。

## 模型和设备

技能训练和试跑见[训练中心](skill-training.md)。
实机的运动保护与急停由机器人运行时及设备实现；参见 [ROS 2 观测与实机边界](robot-safety.md)。
