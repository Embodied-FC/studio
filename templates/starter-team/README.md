# EFC Starter Team

EFC Arena 工作台的参考 T2 球队。球队只通过 Arena 的 `ControlSource` 接口接收单席观测与技能回执，并返回技能指令。

## 安装与开赛

从 EFC Studio 的 **创建示例工程 → Starter Team** 新建球队，在新工程中打开
`efc_starter_team/strategy.py` 的源码蓝图。选中「Within shooting range」修改射门距离，
或选中「Shoot」修改出脚速度。保存后按 **F5** 启动本地仿真调试；Studio 构建当前源码并部署蓝队，
蓝图显示实际比赛中该席执行的调用和分支。改变距离可能在直射和继续寻找传球、带球之间切换；
射门距离之外仍可在没有其他选择时远射。参数只用于此球队的仿真策略。

调试时保存后可显式执行 **Reload Changes**，应用这个策略文件的新版本；编译或校验失败
会保留原策略。其它 Python 文件、比赛配置或模型的变更需要重启 Playtest。
当前进行中的技能仍可结束；新决定采用重载后的逻辑。

### 终端启动

将 Arena、Studio 和 Starter Team 的源码分别放在同一父目录的 `arena/`、`studio/` 和 `starter-team/`。按 Arena 的 README 安装 Workbench 依赖，准备获准使用的机器人模型和网格，并在同一个 Python 环境安装球队提供的兼容 `t2-motion`。激活该环境后，从 Arena 源码目录运行：

```bash
python -m pip install -e ../studio -e ../starter-team
./scripts/start_core.sh --config ../starter-team/config/five.yaml
./scripts/start_core.sh --config ../starter-team/config/five.yaml --wait-for-pilot
./scripts/start_core.sh --config ../starter-team/config/five.yaml --blue-policy '' --no-team-radio
```

完成上述安装后，如果 `arena`、`starter-team` 位于同一目录，可从父目录执行 `efc --project starter-team run`，或在 EFC Studio 打开此项目并运行 Run。请从已激活的同一 Python 环境启动；`efc.yaml` 调用相邻 Arena 的比赛入口，不自带模拟器和运控。

`five.yaml` 使用 T2、22 × 14 米球场、镜像阵型和 300 秒赛程。通常双方自动比赛；第三条命令保留红方球队，蓝方等浏览器玩家进入。强制接管后，离席会自动恢复该侧已配置的策略。裁判可通过启动时打印的完整私有链接查看决策和回放。

## 策略

每席一个 `FootballPilot`，以 10 Hz 从 `SeatObservation`
和上次技能回执独立决策。1 号守门，2/3 号接应，4/5 号补防，按到球时间和在途出脚动态竞争主抢。
近球按门前危险、传球线路和拦截时间选择解围、传球、带球或射门。传球复用 `shoot` 指定方向和球速。
队友可在最后一份邀约发送后继续跑位至 1.45 秒。起身和比赛权限由执行器管理。

- 带球调用 T2 的 `dribble`，使用相机坐标系 FLU 三维球位。比较前方 2 米内的五个方向，
  避开防守者和边线；队友给正在近球带球或出脚的人让球。已启动的带球遇短暂遮挡可继续 0.35 秒，
  不补造观测、不续发指令。2.4 秒内沿攻向净推进不足 0.25 米则放弃本段。带球中优先射门的
  距离阈值从 6 米收紧到 4.5 米；无可行传带路线时仍可选择远射。
- 相机视锥、距离和射线遮挡决定可见性；本机定位和可见目标的几何位置来自仿真。这不是 RGB 检测或真实定位。
- 每人至多每 200 ms 报一次自身位姿、当帧直接看到的球及意图。模拟频道按队隔离，
  延迟 80 ms，包龄上限 750 ms。不能转发记忆中的球。真人接管时原 AI 停发。
- 球记忆最多 2.5 秒，仅用于估计和跑位；无球则扫视搜索。只有本机相机看见球才发起追球、带球或出脚。
  重开球、暂停、判罚、换人会清空该席的历史。关掉队报仍能使用本机观测。
- 决策无需外部推理服务。真机接入仍需提供同坐标系的自定位、检测、时间同步、队内传输和可用技能；
  当前带球技能只支持 MuJoCo，未验证 Thor 上的硬件闭环。

## 工作台 5v5 统计

```bash
python scripts/evaluate_five.py --duration 300 --record
python scripts/evaluate_five.py --opponent chase --side blue --duration 300 --record
python scripts/evaluate_five.py --opponent chase --side red  --duration 300 --record
python scripts/evaluate_five.py --duration 30 --no-radio
```

不指定 `--duration` 时，5v5 评测跑 60 秒。默认输出到独立的 `logs/five_*` 目录，也可用 `--output` 指定新目录。`summary.json` 记录蓝红比分、
每席盲区帧数、决策耗时（微秒，不含运控和仿真）、跌倒与重新直立、触球和出脚。`actions.jsonl`
记录时间线和离线全场采样，不回流给智能体。`--record` 另存原生 `replay/`，可用
`robocup_core.arena.replay.load_bundle` 读取。换色沿用同一开局，不是独立样本，`chase` 不是外部 Brain。

触球来自物理子步，换人或同人间隔超过 250 ms 记新事件。`pass_requests` 是带接球对象的传球请求，
`pass_with_touch` 是执行该传球任务时发起人确实触球的任务数。`target_next_touch` 要求其后 3 秒内
首位不同的触球者是指定接球人，遇重开球或新的传球触球则终止上一笔。该观测不等于稳定控球或因果归因。

`dribble_runs` / `dribble_frames` 统计连续实际带球段数和执行帧数，不按流式请求累加。
`dribble_with_touch` 统计有任一物理子步触球的带球段，`dribble_touches` 只统计上述去重后的带球触球。
`long_shot_requests` 只统计意图为 `shoot` 且请求前球到对方球门中心平面距离严格超过 6 米的出脚请求，
不等于真实射门或射正次数。

## 测试

在准备好上述 Arena 环境及 `pytest` 后，于 starter-team 根目录运行 `python -m pytest tests`。测试包含单席策略、队报隔离、接管恢复、裁判回放和 T2 物理闭环。Arena 源码默认取同级 `arena/`，可通过 `EFC_ARENA_DIR` 指定其他位置。

## 许可证

本仓库自有的球队代码、配置和文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）。Arena、T2 模型、运控权重和其他第三方依赖不因本声明获得授权。
