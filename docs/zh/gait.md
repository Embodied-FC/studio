# 自定义步态：从训练到 Arena 试跑

先让一个 T2 在 Arena 中用你的步态走完 5 秒，再决定是否接入整队策略。Studio 的 `t2/walk` 训练的是**关节残差**：保留球队已有的 T2 基础步态，每 20 ms 读取 77 个观测值，推理得到 31 个归一化修正量，按 `0.06 rad` 的比例叠加到基础关节目标上。它需要原有 `t2-motion` 及匹配权重，不能单独驱动一台 T2。

## 准备一个能运行的环境

- 使用包含训练中心的 EFC Studio 版本。从源码运行时，在 `studio/lab/` 执行 `uv sync --locked --python 3.11`；只有 VSIX 时，按[训练环境](../skill-training.md#训练环境)安装随扩展提供的 Lab。
- 准备 Arena 源码，并按 Arena 的主机安装指南准备 T2 模型和网格。在 Lab 的同一个 Python 环境安装球队提供的 `t2-motion`，例如在 `studio/lab/` 执行 `uv pip install -e "$T2_ROOT/src/motion[virtual-prone]"`，其中 `T2_ROOT` 指向已准备匹配权重且有权访问的 T2 检出目录。
- VS Code 的 `brainStudio.skillPython` 指向这个环境的 Python 绝对路径。若 Arena 不在 Studio 源码的同级目录，让 VS Code 宿主环境中的 `EFC_ARENA_ROOT` 指向 Arena 源码；单独设置 `brainStudio.playtestArenaRoot` 只影响常规 Playtest。

## 用 Studio 跑通第一次训练

1. 在 VS Code 打开并信任 `Walk-Starter/` 或你自己的球队目录，进入 **EFC Studio → Team Project → 训练中心**。独立蓝图目录若没有 `efc.yaml`，从 EFC Studio 的「开始」打开训练中心。Walk Starter 提供任务源码；球队配置 `team.json` 和策略包由下文的训练与导出生成。
2. 在「任务蓝图 → 新建任务」选择 Walk，或用「打开」选择项目内的 `tasks/walk.py`。基线先沿用模板；做第一个自定义实验时，只将 `velocity_tracking` 的权重从 `0.015` 改为 `0.03` 并保存。保留 `walk_v1`、`walk_residual` 的 `scale=0.06`，以及前进 `0.65 m/s`、横移和转速为零的测试指令。Lab 可尝试其他受支持的指令和残差比例，当前 Studio/Arena 导出会拒绝偏离这套固定契约的配置。
3. 点「配置训练」，选本机、CPU、4 个并行环境、2 个线程、4096 步、种子 0。训练成功后，同一运行目录内会有 `ppo.zip`、`task.py`、`task.json`、`run.json` 和 `metrics.jsonl`。评估读取本次运行里冻结的任务快照，后续修改蓝图不会改掉旧实验。用相同采样量和种子再跑自定义任务。
4. 在「训练与评估」先做「Lab 评估」（20 回合），再做「Arena 评估」（5 秒）。Lab 报告中的 `zero_residual` 是同场景、同留出种子的零残差对照，仍会运行 T2 基础步态。比较成功率、跌倒率与到达用时；奖励权重改了之后，不能直接用两次总奖励判断谁走得更好。
5. 在「导出技能」对话框输入 `MyFirstWalk`，确认「导出并装队」。训练中心生成由 `manifest.json` 和 `policy.pt2` 组成的技能包，并导入项目的 `skills/<策略 SHA-256>/`，为蓝方 1 号生成测试配置。若模型已从命令行导出，在「球队技能 → 导入技能包」选择包含这两个文件的目录，再点「绑定蓝方 1 号」保存一份单独的 `team.json`。只导入可信来源的 PyTorch 产物。
6. 点「球队试跑 → 开始试跑」，或在「球队技能」中选择配置试跑。报告中的 `policy_sha256` 应与包内 manifest 一致；`executed_ticks` 应大于零并与 `actor_ticks` 对照。检查 `forward_displacement_m`、`below_fall_threshold_ticks`、`recovery_ticks`。默认的 Arena `walking-test` 通过线为 5 秒内向前至少 1.5 米、没有跌倒帧、没有起身接管。这张成绩单只说明固定动作在虚拟 T2 上走通，不衡量赢球或真机表现。

## 命令行复现

以下假设 `studio/`、`arena/`、`Walk-Starter/` 放在同一父目录，Lab 环境已按上文准备。从该父目录运行，所有新产物写入独立临时目录：

```sh
export EFC_ARENA_ROOT="$PWD/arena"
PY="$PWD/studio/lab/.venv/bin/python"
RUN="$(mktemp -d "${TMPDIR:-/tmp}/efc-first-walk.XXXXXX")"
mkdir "$RUN/team"

"$PY" -I -m efc_lab.cli lab train Walk-Starter/tasks/walk.py \
  --device cpu --num-envs 4 --workers 2 --steps 4096 --seed 0 --output "$RUN/train"
"$PY" -I -m efc_lab.cli lab evaluate "$RUN/train" --episodes 20 > "$RUN/lab.json"
"$PY" -I -m efc_lab.cli lab evaluate "$RUN/train" \
  --target arena --scenario walking-test --seconds 5 > "$RUN/arena.json"
"$PY" -I -m efc_lab.cli lab export "$RUN/train" --name MyFirstWalk --project "$RUN/team"
"$PY" -I -m efc_lab.cli lab match "$RUN/team/team.json" \
  --seconds 5 --output "$RUN/match.json" --record "$RUN/replay"
"$PY" arena/scripts/core_demo.py --replay "$RUN/replay"
```

打开逐帧回放的 `commands.jsonl`，核对 `blue_1` 是否收到 `lab:exported-walk` 的 `raw_joint` 指令。固定向前场景可以确认技能已执行；是否比原步态更稳或更快，还需要用留出场景和零残差对照评估。

## 接入 Motion 时该改哪里

| 入口 | 运行内容 | 调试时看什么 |
| --- | --- | --- |
| 训练中心「打开示例蓝图」 | `graph/` 里的 `inspect_walk` 用 `node/` 下的推理节点读取技能包；默认用一帧全零输入，输出 31 个残差。 | 核对模型输入输出、包路径和指纹。这张图没有驱动物理。 |
| 训练中心或 CLI 的 Arena 1v1 | `efc_lab.match` 的专用 Pilot 从 MuJoCo 读取实时状态，组装观测、运行基础步态和残差，再由受裁判约束的 `raw_joint` 提交 `q_des`。 | 看 `match.json` 和回放中的执行、位移与跌倒；此场固定向前，不运行 Starter Team 的策略图。 |
| Starter Team 的 F5 Debug | 策略向席位返回 `SkillCommand("walk", …)`，Arena 交由已安装的 `t2-motion` 执行。 | 在 [Playtest](../playtest.md) 看蓝图 Trace，暂停并推进一个运控周期，在裁判台核对该席的当前技能和回执。 |

Starter Team 的 `efc_starter_team/football.py` 已经有一条调用 Motion 的路径：把跑位目标换算成机身坐标下的 `vx`、`vy`，再传出转速 `vtheta`，可附带头部角度。若你只想看最小调用，在同一个 `FootballPilot` 内可以返回：

```python
return self._command(now, "walk", vx=0.65, vy=0.0, vtheta=0.0)
```

其中 `_command` 为当前席生成递增的 `seq`，速度单位为 `m/s`、转速为 `rad/s`。这是已有 T2 步态的调用方式；`football.py` 修改属于运行时代码，验证时需要重启 Playtest。Trace 的战术意图和运控是否实际执行要分开看：例如暂停、判罚、起身都可能使合法的走路请求暂未执行。

要让常规 Playtest 也用新步态，球队需在自己的 `t2-motion` 中提供并注册实际执行的控制器，在 Arena 桥接的 `motion_asset().skill_factories` 中替换已有 `walk` 工厂，或注册新技能并让 Pilot 显式调用。若要让 `chase` 等确实走相同步态，也要核对它们使用的共享运控运行时，单改 `walk` 入口不能证明其他技能走了新控制器。新增控制器要匹配关节顺序、观测坐标与归一化、20 ms 周期、限幅与 PD；将训练残差调到 0 做对照，并在切换技能、复位或摔倒恢复时处理每席的控制器历史。

**当前缺口：** `components.motion` 是 Team Project 的源码位置，不会自动安装控制器；训练中心写出的测试 `team.json` 也不会被 Starter Team F5、整队打包或虚拟硬件比赛自动加载。Lab 残差观测使用仿真的机身高度、线速度和航向，常规运控桥没有原样提供完整输入；真正接入前要提供对应估计或重新定义训练观测。正式虚拟硬件模式由机器人应用执行运控，Arena 只提供传感与物理。切换斜向、转身、起停和恢复都需要单独闭环验证，不能用 5 秒定速向前覆盖。
