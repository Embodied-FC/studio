# 本地比赛：从 Starter Team 到蓝图调试

在 VS Code 的 EFC Studio 活动栏选择「新建项目 → Starter Team」，输入名称并选择父目录。Studio 打开新项目，并打开 `efc_starter_team/strategy.py` 的 `select_play` 蓝图。也可以直接打开已有 Starter Team 目录；项目根的 `efc.yaml` 用 `playtest.blueprint` 指向蓝图，用 `playtest.build` 指向编译脚本。

## 环境

需要本地 EFC Arena 源码、Arena Workbench 的 Python 依赖、模型和 T2 软件运控。先按 Arena README 的 Workbench 环境说明准备依赖。Starter Team 模板包含策略和比赛配置。

通常把 `arena/` 和项目放在同一父目录，并使用 Arena 的 `.venv`。Studio 也会检查 `EFC_ARENA_ROOT` / `EFC_ARENA_DIR`、当前工作区及其父目录和上一次成功使用的 Arena。找不到时，在 VS Code 设置 `brainStudio.playtestArenaRoot` 为 Arena 源码目录。如果依赖装在其他 Python 环境，在 `brainStudio.playtestPython` 指定解释器的绝对路径。每场比赛的端口由 Arena 分配。

## 改一个参数再上场

1. 在 `select_play` 蓝图工具栏点「射门距离」。也可以通过「定位源码节点」选择 **Within shooting range**。
2. 属性面板里的 **Shot distance** 默认是 `6.0 m`，决定普通持球时允许出脚的距离；**Carry shot distance** 默认是 `4.5 m`。试着把 **Shot distance** 改为 `8.0 m`，再点「保存源码」。**射门球速**可直接定位 **Shoot** 的 **Shot speed**。
3. 按 **F5**。Studio 保存该项目内未保存的文件，编译并启动真实的本机 T2 5v5 比赛。Arena 就绪后默认打开浏览器，Studio 蓝图显示本场策略实际经过的节点。即使扩大射门距离，队员也要满足控球、位置和射门线路等条件才会射门。

| 操作 | 入口 | 行为 |
| --- | --- | --- |
| Debug | `F5` | 开始比赛并连接蓝图 Trace；观战页有调试时钟 |
| Play | `Ctrl+F5` | 开始比赛和观战；不采集 Starter Team 蓝图 Trace |
| 停止 | `Shift+F5` | 结束本次 Arena 会话，释放端口并保留已写入的轨迹、录像和日志 |
| 重启 | `Ctrl+Shift+F5` | 等待上一场停止，再用当前项目源码启动新会话 |
| 在编辑器内看比赛 | 命令面板「在编辑器内查看本地比赛」 | 将同一场比赛显示在蓝图旁边。要默认这样打开，将 `brainStudio.playtestView` 设为 `embedded` |
| 加载修改 | 命令面板「Reload Changes · 加载修改」 | 在进行中的 Debug 比赛里，保存并加载新版策略，保持当前物理场景和比分 |

蓝图的 Playtest 轨迹可筛选比赛席位。在并排观战中切换球员也会切换蓝图席位；图里的「本帧节点」可定位实际执行的调用或分支。比赛运行的是启动时保存的快照。改动源码后，先保存并成功加载修改，或撤销到正在运行的版本，才能继续用图上的节点地址看 Trace。热重载会替换当前策略及对应轨迹；验证或激活失败时，比赛仍使用上一版策略。

## 暂停、断点和重跑

- **仿真时钟**：在 Debug 观战页暂停或继续。暂停后可向前推进一个物理步、一个运控周期、到下一次策略决策或到下一项事件。等待下一项决策或事件时，时钟可能短暂显示正在推进，之后返回已暂停或超时状态。
- **条件断点**：命令面板执行「设置 Playtest 断点」。等到蓝图收到真实记录后，选择席位和节点，输入比较条件。分支可用 `taken == true`；要看球员距离球不足半米却没选择射门的决策，可在 `select_play` 的入口或相关分支设置 `ball_distance < 0.5 and selected_action != "Shoot"`。`and` 要求两个比较都成立。这里的距离来自同一帧的策略入参 `inputs.ball_distance`，球位置未知时不匹配；`selected_action` 来自策略返回的 `output.intent`，比较时忽略大小写。这个字段表示蓝图选定的意图，实际运控是否执行可在快照里另看。
- **命中与快照**：命中时 Studio 保存该次决策并请求 Arena 暂停。断点只命中一次；「查看 Playtest 断点快照」可重新打开记录。因为暂停请求要经由宿主，暂停时刻和命中记录的时刻可能不同。
- **从回放位置重跑**：在 Arena 回放里定位到要试验的时刻，从并排观战页触发重跑；也可以通过命令面板「从回放位置重跑本地比赛」选择一份完整录像和时间。从回放重建机器人和球的场景后，会使用当前项目源码启动一场新的 Debug 比赛。录像不恢复策略内部记忆，也不保证重演原比赛的结果。

## 故障定位与范围

- 看不到 F5 操作时，检查是否打开并信任了含 `efc.yaml` 的 Starter Team 工作区。在多项目窗口，把焦点移到目标项目的蓝图，或通过命令面板选择球队。
- 启动失败时打开「查看本地比赛输出」。输出包含会话目录和 `arena.log` 的路径。若日志提示 Python 缺少 MuJoCo、Workbench 或 T2 运控，把 Studio 指向能独立启动 Arena 的解释器。
- 比赛已开但没看到 Trace 时，先确认用的是 Debug，席位来自 Starter Team，蓝图和正在运行的源码版本一致。Trace 等待已验证的真实决策，不会补出没有发生的动作。嵌入页在连接阶段提示重试时，也可点「在浏览器中打开」。
- 本流程验证的是本地 MuJoCo 5v5 策略调试。比赛由本机服务提供，观战页关闭不等于停止模拟；用 Studio 的 Stop 结束会话。记录文件可以保留，但调试观战链接里的临时控制凭据不应分享。
