# C++ 函数与 Python 决策图

先检查 `football.cpp`。在受信任的本地工作区中打开示例，使用安装了 `brain-studio` SDK 的
Python 3.10+ 及 C++17 编译器，在示例目录执行：

```sh
python3 -m brain.cpp build football.cpp
python3 decision.py > before.json
```

构建命令会加载你编译的本机代码。它在同目录生成 `football_nodes.py` 和带指纹的动态库。
插件不会代替你执行构建。右键 `decision.py` 选择 `EFC Studio: 打开源码蓝图`，
点「回放」选择 `before.json`，查看 `In shooting range`：输入 `1.2 m`，半径 `0.65 m`，
返回 `false`，本帧 `Chase`。把调用处的 `radius` 改为 `1.5` 并保存。

用「新建项目」生成的 C++ 模板还包含 `football_nodes.pyi`，无需构建就可查看并编辑蓝图。
如果更改了 C++ 函数签名或注册参数，构建后从新生成的动态库更新声明：
`python3 -m brain.cpp stub path/to/new-library.dylib --output football_nodes.pyi`（Linux 使用 `.so`）。

```sh
python3 decision.py > after.json
```

加载 `after.json`，结果应为 `Shoot`。试试在 `distance` 输入线上插入 `add_margin`。
编辑图只会改 `decision.py`。改注册或算法后重新构建，再重启 Python 进程。
本示例不连接机器人，也不下发任何动作。
