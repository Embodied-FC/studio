# Decision：学习传球、射门和跑位选择

在一帧球场状态里，球员该传球、射门还是跑位？Decision 示例把这个问题做成离线模仿学习：从已标注的状态学习三个动作，再加载检查点预测一条新状态。`move` 表示继续移动或寻位；示例不输出接球队员、跑位目标、关节控制，也不驱动 Arena 比赛。

在 Studio 命令面板执行 **EFC Studio: 运行实验训练器**，选择 **决策（Decision）**，先训练，再对同一个运行目录做评估。也可以用 Python 3.10 或更新版本直接执行，无需安装训练依赖：

```sh
python3 trainers/decision/train.py train --output ./decision-demo
python3 trainers/decision/train.py evaluate --run ./decision-demo
python3 trainers/decision/train.py predict --run ./decision-demo \
  --input trainers/decision/example-state.json
```

训练目录必须是新目录。`training.jsonl` 冻结输入，`metrics.jsonl` 记录训练指标，`run.json` 记录种子、数据及模型指纹；`checkpoint.json` 保存特征顺序、动作顺序和学出的参数。评估读取这份检查点，在 `evaluation.json` 记录准确率、只猜评估集多数类的基线、交叉熵和混淆矩阵（行是真实标签，列是预测）。再次运行会刷新默认报告；需保留多个报告时可用 `--output 新文件.json`。预测同样从磁盘加载模型，输出本次选择和三个动作的概率。

内置数据在一个 **14 × 9 米** 的示例球场生成。无球时只允许跑位，评估与预测均直接返回 `move`。控球时，规则教师综合离球门的距离、射门线路、队友的向前传球空间、传球线路及逼抢情况；多分类逻辑回归从这些足球几何特征学习选择传球、射门或继续移动。

默认训练集和留出集使用分开的随机种子和回合编号。查看 `with_possession` 子集，单独比较控球时的模型与多数类基线。离线分类指标衡量模型对教师规则的复现程度；选择是否有利于进球需要在比赛中另行验证。

### 换成自己的数据

训练源和留出源都是 UTF-8 JSONL，一行一帧。每条包含 `episode_id`、`state`、`action`：

```json
{"episode_id":"match-015","state":{"self":[5.7,0.4],"ball":[5.9,0.4],"has_ball":true,"teammates":[[3.1,1.2]],"opponents":[[6.6,-2.0],[4.4,1.5]]},"action":"shoot"}
```

以场地中心为原点，x 轴正向始终指向对手球门，`[x,y]` 单位为米。若原始回放中本方朝 −x 进攻，先将所有坐标旋转 180°；不同尺寸场地要先明确自己的坐标变换。`self` 是决策球员，`teammates` 不含自己，可含 0–10 人，`opponents` 可含 0–11 人。球员控球时 `has_ball` 为 `true`，球与球员距离不能超过 0.8 米。标签必须是 `pass`、`shoot` 或 `move`，训练集至少包含每类一个样本。无球帧的标签必须是 `move`。

从已有回放提取状态后，用可信教师或人工标注动作。用整场比赛或独立场景分割训练与评估；一场比赛的所有帧应共享同一编号，用重命名的方式分到两边会让结果失真。程序会拒绝训练和评估间重复的 `episode_id`。每个文件最多 8192 行样本和 32 MiB。自定义数据使用下面的命令行入口：

```sh
python3 trainers/decision/train.py train --data train.jsonl --output ./decision-replays
python3 trainers/decision/train.py evaluate --run ./decision-replays --data heldout.jsonl
```

`predict --input` 只接收上例的 `state` 对象，无需标签。要检验比赛价值，应进一步把决策接入同样的球队控制程序，对同一批场景和对手比较进球、失球和比赛结果。
