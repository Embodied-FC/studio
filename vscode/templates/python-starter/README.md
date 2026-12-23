# 空白 Python 蓝图

`main.py` 是这个项目的策略源码。入口 `decide` 目前原样返回输入 `value`。

1. 在源码蓝图中打开 `main.py`。也可在文件资源管理器中右键文件，选择「EFC Studio: 打开源码蓝图」。
2. 试试从节点库把 Clamp 拖到画布，接到输入 `value` 和 Return，再保存源码。
3. 选择 Offline，输入 `[{"value":1.5}]` 执行一帧。添加默认 Clamp 后，结果会是 `1.0`。

项目使用 EFC Studio SDK。扩展可以直接查看与编辑蓝图；若要在终端 `import main`，请先在当前 Python 环境安装 `brain-studio`。
