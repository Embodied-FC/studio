# End-to-End：从传感器到关节目标

这个示例训练一台 T2 在受扰动后站立 1 秒。策略每 20 ms 接收一次 MuJoCo 陀螺仪、加速度计和关节编码器读数，输出 31 个关节位置目标。它从随机初始化的网络开始训练，执行时只经过 Arena 的关节 PD，没有球队运控权重。

| 输入 | 维数 | 单位和预处理 |
| --- | ---: | --- |
| IMU 陀螺仪 | 3 | IMU 局部轴，rad/s ÷ 5 |
| IMU 加速度计 | 3 | IMU 局部轴，比力 m/s² ÷ 9.81 |
| 关节编码器角度与角速度 | 62 | Arena T2 执行器顺序：31 个相对初始姿态的角度（rad），再接 31 个角速度（rad/s ÷ 10） |

两个 IMU 通道和 62 个编码器通道直接取自 MuJoCo 的 `sensordata`。策略与价值网络共用这 68 个输入。训练环境会读取机身高度、倾斜和水平速度打分，并在复位时扰动机身倾角和水平速度；这些量不作为模型输入。场景没有球和对手。

动作的每个分量裁剪到 ±1，乘 0.15 rad 后加到固定初始姿态，再按模型关节角限位裁剪。生成的 `JointTarget` 交给 Arena 的 `MujocoPlant`，其 PD 在每个 2 ms 物理子步更新。零动作对照始终请求同一个初始关节姿态，因此仍有 PD，适合检验学到的动作是否有用。

## 跑一轮训练和评估

需要 [Lab 环境](../../lab/README.md)和带 T2 模型与网格的 Arena 源码。本示例不要求额外安装 `t2-motion`。若两仓库不在同一父目录，或使用 VSIX 内的 Lab，请设置 `EFC_ARENA_ROOT`，也可给下列命令加 `--arena-root /path/to/arena`。

在 Studio 仓库根目录运行：

```sh
uv sync --project lab --locked --python 3.11
export EFC_ARENA_ROOT=/absolute/path/to/arena  # 同级源码可省略
lab/.venv/bin/python trainers/end-to-end/train.py train --output output/end-to-end-first
lab/.venv/bin/python trainers/end-to-end/train.py evaluate --run output/end-to-end-first
```

Studio 也可通过「运行实验训练器 → 端到端」启动，解释器使用 `brainStudio.skillPython` 所选的 Lab Python。训练必须指定新目录；`--steps` 默认 2,048，PPO 会按完整 rollout 取整。训练目录包含：

- `run.json`：随机种子、输入输出布局、模型文件指纹、控制周期与 checkpoint 指纹。
- `metrics.jsonl` 和 `ppo.zip`：Lab 的训练进度及已保存的 PPO checkpoint。
- `evaluation.json`：评估生成。同一组留出起点分别运行确定性策略和零动作对照，报告站满 1 秒的比例、跌倒率、平均回报和回合长度。默认 12 回合，可用 `--episodes 100` 扩大样本。

评估只加载可信来源的 checkpoint。报告中的 SHA-256 用于确认文件与运行记录匹配，不能证明来源可信。

## 如何读结果

比较配对起点下策略和零动作的站立成功率及平均回报。若要判断提升是否稳定，应增加留出回合并使用不同种子重新训练和评估。

示例验证的是仿真传感器到关节控制的训练、保存和评估链条。它没有加上真实设备的传感器标定、偏差或延迟模型，也未验证走路、带球、比赛或实机；产物当前不能直接导入 Arena 球队或发布到机器人。
