# ROS 2 源码蓝图轨迹

独立可选适配器。仅观测：不连接运动控制接口，不加载策略，不把收到的值写回黑板。
默认话题 `/brain_studio/trace`，类型 `std_msgs/msg/String`，每条是一个球员在一张图中
一次执行的 UTF-8 JSON。录制文件每行一条，使用源码蓝图轨迹导入，不是旧的 `brain.frame.v1`。

```json
{"graph":"Striker","player":2,"tick":42,"events":[{"node":"0.0","values":{"ball":[1.2,3.4]}},{"node":"0.1","values":{"decision":"chase"}}]}
```

`graph` 和 `node` 必须与源码投影的 ID 一致；事件按实际访问顺序添加，可重复。
可附加 `sourceHash`（64 个小写十六进制字符）。需要校验版本时请在采集端填入真实源码摘要，
例如使用 `adapters.booster.trace.AttackTrace` 生成的完整记录。录制器不伪造摘要。
位置型节点 ID 在换序后会变化，回放前请核对源码版本。`player` 支持非负整数或字符串，
`tick` 是非负整数。标识符和键为 1 至 256 字节，整数范围为 ±(2^53−1)，只允许有限数值，
`values` 是最多嵌套 8 层的 JSON 对象，每条 1 至 256 个事件，整体最多 64 KiB。

## 接入

Python 端需要已激活的 ROS 2 环境（`rclpy`、`std_msgs`）。在仓库根目录运行，或在环境中安装
EFC Studio 的 Python 包。两端复用宿主提供的已初始化节点，保持发布器、订阅句柄和节点存活。

```python
from adapters.ros2 import TracePublisher, subscribe

publisher = TracePublisher(node)
accepted = publisher.try_publish(record)  # 例如一条 AttackTrace 记录
subscription = subscribe(node, print)    # 在观测端使用
```

C++ 端在宿主 CMake 中 `add_subdirectory(adapters/ros2)` 并链接 `brain_ros2_trace`。
依赖 C++17、`ament_cmake`、`rclcpp`、`std_msgs` 和 nlohmann/json 3.11 的头文件。

```cpp
#include "trace.hpp"

brain::ros2::TracePublisher publisher(*node);
bool accepted = publisher.try_publish({
    {"graph", "Striker"}, {"player", 2}, {"tick", 42},
    {"events", {{{"node", "0.1"}, {"values", {{"decision", "chase"}}}}}}
});
auto subscription = brain::ros2::subscribe(*node, [](const auto& record) {
  // Consume the validated snapshot in the observer.
});
```

`try_publish` 在调用线程校验并序列化快照，不等待 DDS 或队列空位；返回真只表示已入队。
请持续 spin 节点，建议使用独立调试执行器。两端均使用不随 `/clock` 暂停的定时器，每 5 ms 发送一批，队列深度 16；
无效记录或满队列返回假，计入 Python `dropped` / C++ `dropped()`。非硬实时，
Best Effort、Keep Last 16、易失，不保证每帧抵达或退出前清空，不计算网络丢包。
回调由执行器调用。请在可信 ROS 域中使用，避免记录敏感观测值。

## 录制

启动前让发布器和录制器使用同一 ROS 域。以下仅在本机执行，按 Ctrl+C 停止。
文件以独占新建模式打开；用 `-` 输出到标准输出。可选 `--count 100 --timeout 30`，
到时未收够指定数量则返回非零。

```sh
ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=91 python -m adapters.ros2 record match.jsonl
```

## 独立构建与验证

从仓库根目录执行。普通环境无需 ROS，`python3 -B test/ros2_trace_test.py -v` 仅跑格式检查。
启用回环测试需要 Cyclone DDS 和 `rmw_cyclonedds_cpp`。测试设置本机发现、独立域号和临时日志目录，
在 `/brain_studio/trace/probe` 发出探针，C++ 收到后加标记并发回默认话题，Python CLI 录制并比对。
测试程序不会随默认构建生成。若系统未装 JSON 头文件，先构建主工程或指定
`-DBRAIN_JSON_INCLUDE=/path/to/include`（其中有 `nlohmann/json.hpp`）。

```sh
source /opt/ros/humble/setup.bash
cmake -S adapters/ros2 -B build/ros2 -DBRAIN_ROS2_TEST_PEER=ON
cmake --build build/ros2 -j 2
BRAIN_ROS2_PEER="$PWD/build/ros2/brain_trace_peer" python3 -B test/ros2_trace_test.py -v
```

macOS 上验证过的 RoboStack Humble 方式：在未激活 Conda 编译器的 shell 中使用系统
Apple Clang，避免较旧的 Conda 链接器不识别新 SDK。将 `ROS_PREFIX` 改成实际环境目录。

```sh
export ROS_PREFIX="$HOME/miniconda3/envs/robocup_mujoco"
export AMENT_PREFIX_PATH="$ROS_PREFIX" CMAKE_PREFIX_PATH="$ROS_PREFIX"
cmake -S adapters/ros2 -B build/ros2-mac -DBRAIN_ROS2_TEST_PEER=ON \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DCMAKE_C_COMPILER=/usr/bin/clang \
  -DCMAKE_CXX_COMPILER=/usr/bin/clang++ -DPython3_EXECUTABLE="$ROS_PREFIX/bin/python"
cmake --build build/ros2-mac -j 2
BRAIN_ROS2_PEER="$PWD/build/ros2-mac/brain_trace_peer" \
  conda run --no-capture-output -p "$ROS_PREFIX" python -B test/ros2_trace_test.py -v
```
