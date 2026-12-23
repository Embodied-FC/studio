# Team Project：机器人应用开发、构建与部署

在项目根目录创建 `efc.yaml`。VS Code 打开该文件夹后，在 **EFC Studio → Team Project**
可查看 Perception、Brain、Motion、Models 和 Robot，以及项目支持的工作流。命令行可以使用同一份清单；
CLI 不依赖 VS Code，扩展也不要求单独安装 CLI。

## 在本机构建镜像

从 **新建项目 → 球队容器 · 打包入门** 开始，或给现有项目根目录的 `efc.yaml` 添加 `image`。构建机需要 Docker 和 Buildx。例如，已有可执行文件 `start.sh` 的球队可使用：

```yaml
version: 1
name: Example FC
image:
  base: ubuntu:24.04
  platform: linux/arm64
  entrypoint: ./start.sh
```

在 **Team Project → Package** 选择平台，或在项目目录执行：

```sh
efc package --platform linux/arm64 --dry-run
efc package --platform linux/arm64
efc package --platform linux/amd64
```

`--dry-run` 可预览生成的 Dockerfile 和命令。实际构建使用 Buildx 把单个平台的镜像加载到本机 Docker，然后检查平台及启动入口。检查不会执行球队程序，也无法证明程序能连接机器人。跨架构构建需要支持目标平台的构建器。镜像不会自动发布或部署。

自动生成模式把项目放在 `/app`，保留项目的 `.dockerignore` 规则并额外排除版本库、虚拟环境、训练记录和常见密钥文件。仍请通过 `.dockerignore` 排除项目私有数据。若需要 ROS 2，可在 `ubuntu:24.04` 的 `image` 下添加 `dependencies: [ros2-jazzy]`，并在启动脚本中执行 `. /opt/ros/jazzy/setup.sh`。

已有 Dockerfile 的项目可改用以下配置。构建上下文仍为项目根目录，文件过滤由项目自行负责。`entrypoint` 应与镜像的 `ENTRYPOINT` 一致。

```yaml
version: 1
image:
  dockerfile: deploy/Dockerfile
  platform: linux/amd64
  entrypoint: /usr/local/bin/robot
```

## 自定义项目任务

```yaml
version: 1
name: Example FC
components:
  perception: src/perception
  brain: [src/brain, strategy]
  motion: src/motion
  models: models
  robot: robot
tasks:
  build:
    argv: [./tools/robot-app, build]
  package:
    argv: [./tools/robot-app, package, '--platform={platform}']
  run:
    argv: [./tools/robot-app, run]
  play:
    argv: [./tools/robot-app, play, --arena, '{arena}']
  deploy:
    argv: [./tools/robot-app, deploy, --robot, '{robot}']
  publish:
    argv: [./tools/robot-app, publish]
```

若同时设置 `image` 和 `tasks.package`，优先执行球队自定义的 `tasks.package`。示例中的 `tools/robot-app` 由球队提供。可以直接填现有的可执行文件与参数，也可以用一层项目脚本
调用已有的 CMake、容器构建、模拟器、Arena 或部署工具。Studio 不规定构建工具、机器人 SDK、
训练框架或镜像仓库，也不生成或替换球队的业务代码。

- `version` 当前须为整数 `1`；`name` 可省略。
- `components`、`tasks` 及其成员都可按项目支持的范围省略。组件路径是相对项目根的字符串或字符串列表。
  VS Code 会标出未配置的组件和不可用的路径。目录在资源管理器中定位，文件可直接打开。
- 每项任务有非空字符串数组 `argv`。第一项是可执行文件，其他项按原样传递，不经过 shell 展开。
  `cwd` 可选，默认为项目根；不能使用 `..`，也不能经符号链接逃出项目。
- `package`、`play`、`deploy` 必须分别使用 `{platform}`、`{arena}`、`{robot}`。可以用完整参数，
  也可嵌入 `--platform={platform}` 形式的参数。YAML 中以 `{` 起始的参数要加引号。
- 清单使用 YAML 1.2 的普通映射、列表和标量。不接受 YAML 引用、重复键或未知配置字段。

## 工作流

| 操作 | CLI | 配好的任务负责 |
| --- | --- | --- |
| Build | `efc build` | 编译机器人应用 |
| Package | `efc package --platform linux/arm64` | 构建目标平台的 OCI 镜像；也支持 `linux/amd64` |
| Run | `efc run` | 在本地启动虚拟机器人和应用 |
| Play | `efc play --arena localhost:8080` | 让应用加入指定 Arena |
| Deploy | `efc deploy --robot robot.example` | 将产物部署到指定机器人；也接受主机名 |
| Publish | `efc publish` | 将产物发布到项目脚本指定的目的地 |

Studio 只在用户显式执行操作时启动所选任务，不会在打开项目、读取清单、启动运行或部署时
自动补做其他任务。任务未配置时不可用。进程沿用调用环境，任务不读标准输入。
VS Code 只在受信任的工作区执行任务，将日志写入 **EFC Studio · Team Project** 输出通道；
进度通知和正在运行的任务都可取消操作。Deploy 和 Publish 会在执行前显示将启动的命令。
取消会停止受管理的本地进程，已经交给外部系统的操作由项目工具处理。

在 Studio 源码目录打包可独立安装的 CLI：

```sh
npm pack --workspace @embodied-fc/efc
npm install -g ./embodied-fc-efc-0.9.4.tgz
```

终端只应在可信项目中运行 `efc`。默认从当前目录向上搜索 `efc.yaml`，
也可用 `efc --project /path/to/project ...` 指定目录或清单路径。加 `--dry-run`
只打印实际工作目录和参数，不启动任何命令，例如：

```sh
efc --project . play --arena localhost:8080 --dry-run
efc --project . deploy --robot robot.example --dry-run
```
