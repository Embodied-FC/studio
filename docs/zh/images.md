# 球队镜像：构建、运行与部署边界

本指南面向希望把机器人应用封装为容器镜像的球队。`efc.yaml` 是项目工作流清单；内置 Package 使用 Docker Buildx 构建一个目标平台的镜像并加载到本机 Docker。它不会自动运行、推送或部署镜像。CLI 和 VS Code 扩展使用同一套项目配置与执行器。

```mermaid
flowchart LR
    M[efc.yaml + 项目文件] --> P[Package: Docker Buildx]
    P --> I[本机临时镜像]
    I --> V{平台和入口元数据匹配?}
    V -- 是 --> T[本机 efc/... 标签]
    V -- 否 --> E[报错并保留原标签]
    T -. 球队自行配置 .-> R[Run / Play / Deploy / Publish]
```

## 准备与最小示例

需要 Node.js 18 或更新版本、可用的 Docker 和 Buildx；跨架构构建还需要支持目标平台的构建器。CLI 可独立于 VS Code 使用，从 Studio 源码目录安装：

```sh
npm pack --workspace @embodied-fc/efc
npm install -g ./embodied-fc-efc-0.9.4.tgz
```

包文件名中的版本号以 `npm pack` 的实际输出为准。在可信项目目录创建以下文件：

```yaml
# efc.yaml
version: 1
name: Example FC
image:
  base: ubuntu:24.04
  platform: linux/arm64
  entrypoint: ./start.sh
```

```sh
# start.sh
#!/bin/sh
printf '%s\n' 'Example FC container started'
```

先预览，再构建：

```sh
efc package --dry-run
efc package --platform linux/arm64
```

预览输出包括生成的 Dockerfile、Buildx 命令、检查和重新打标签的命令；它不启动 Docker。实际构建成功后，示例产物为本机 Docker 中的 `efc/example-fc:linux-arm64`，不是导出的 tar 文件或远程仓库镜像。可用 `docker image inspect efc/example-fc:linux-arm64` 查看，并在目标架构可运行的主机上执行 `docker run --rm efc/example-fc:linux-arm64` 验证这个简单示例。运行真实球队程序前须自行配置其设备、网络和运行参数。

默认在当前目录向上查找 `efc.yaml`；也可指定 `efc --project /path/to/team package --dry-run`。`--platform` 支持 `linux/arm64` 和 `linux/amd64`，覆盖内置镜像清单中的默认平台。镜像标签使用规范化的项目名；未设置 `name` 时使用目录名，实际标签以预览的 `image.tag` 或成功日志为准。

在 VS Code 中打开项目文件夹并信任工作区，在 **EFC Studio → Team Project → 工作流 → Package** 选择平台。输出在 **EFC Studio · Team Project** 通道；通知和工作流中的运行项可取消。扩展无需单独安装 CLI，但构建仍需要 Docker 和 Buildx。

## 清单与构建方式

自动生成模式要求 `base`、`platform`、项目内相对路径 `entrypoint`。Studio 将项目复制至镜像的 `/app`，把指定入口复制为可执行文件，并设置 exec 形式的 `ENTRYPOINT`。项目根 `.dockerignore` 的规则会保留，生成模式还强制排除 Git 元数据、虚拟环境、`runs`、常见密钥和凭据等；请自行排除其他私有文件。`.dockerignore` 必须是大小不超过 256 KiB 的普通文件，不能是符号链接。

需要 ROS 2 Jazzy 时，可在上例的 `image` 内加入 `dependencies: [ros2-jazzy]`；目前该依赖只支持 `ubuntu:24.04` 基础镜像，安装的是 `ros-jazzy-ros-base`。如程序需要 ROS 环境，在入口脚本中显式执行 `. /opt/ros/jazzy/setup.sh`。其他依赖请自行准备或使用自定义 Dockerfile。

已有 Dockerfile 的项目可用：

```yaml
version: 1
name: Example FC
image:
  dockerfile: deploy/Dockerfile
  platform: linux/amd64
  entrypoint: /usr/local/bin/robot
```

```dockerfile
# deploy/Dockerfile
FROM ubuntu:24.04
COPY robot /usr/local/bin/robot
ENTRYPOINT ["/usr/local/bin/robot"]
```

这里的 `robot` 是球队提供的、适用于目标平台的可执行文件。构建上下文仍是项目根目录；Dockerfile 和相应忽略规则由项目自行维护。`dockerfile` 与 `base`、`dependencies` 不能同时设置。自定义模式的 `entrypoint` 可以是镜像内绝对路径，也可以是相对于 `/app` 的路径；应与镜像的 exec 形式 `ENTRYPOINT` 对应。入口与 Dockerfile 的项目路径不能越过项目根目录。

如果同时配置 `tasks.package` 和 `image`，自定义任务优先，且须传入 `--platform`；此时球队脚本决定产物和验证方式，不享有下述内置镜像验证的保证。其他任务及参数格式见 [Team Project 指南](../team-project.md)。

## 产物与运行、部署

内置 Package 先以临时标签构建并加载，再读取镜像的操作系统、架构及入口元数据；通过后才更新最终标签并清理临时标签。平台或入口不匹配会报错，已有最终标签不会因该检查失败而被替换。该检查**不执行入口程序**，也不验证依赖、通信、设备访问或机器人行为。实际运行需在适合的环境另行验证。

| 操作 | 当前职责 |
| --- | --- |
| `efc package` / 扩展 Package | 内置模式构建、加载和检查本机镜像；自定义 `tasks.package` 则由球队负责 |
| `efc run`、`efc play --arena localhost:8080` | 分别执行球队配置的 `tasks.run`、`tasks.play`；不会自动启动镜像或补做 Package |
| `efc deploy --robot robot.example` | 执行球队配置的 `tasks.deploy`；传输、设备适配和远端启动由球队工具负责 |
| `efc publish` | 执行球队配置的 `tasks.publish`；仓库地址、认证及推送由球队工具负责 |

没有相应任务时操作不可用。任务的 `argv` 是直接执行的参数数组，不经 shell 展开，且不读取标准输入。扩展在执行 Deploy 或 Publish 前显示命令并请求确认；CLI 可加 `--dry-run` 检查工作目录和参数。取消会停止受管理的本地进程，已经交给外部系统的操作由球队工具处理。不要把构建成功视为部署成功。

## 排错

| 现象 | 检查方向 |
| --- | --- |
| Package 不可用、清单报错 | 检查项目根目录 `efc.yaml`、`version: 1`、`image` 必填字段，或配置 `tasks.package`；扩展中还需信任工作区。 |
| Docker 或 Buildx 无法启动 | 确认 Docker 服务可用，运行 `docker buildx version` 和 `docker info`；跨架构时检查构建器是否支持目标平台。 |
| 入口或 Dockerfile 不存在 | 路径以项目根为基准；生成模式入口须是项目内普通文件。确认 `.dockerignore` 没有排除构建所需文件。 |
| 平台或入口不匹配 | 用预览确认目标平台及预期入口；检查 Dockerfile 的 `ENTRYPOINT` 和 `WORKDIR`，使用 exec 形式。构建检查只比较平台与入口元数据。 |
| 镜像构建通过但启动失败 | 单独运行镜像并检查程序日志、目标架构、运行库、环境和设备；Package 不执行程序。 |
| 自定义任务缺少参数或失败 | `tasks.package` 需使用 `{platform}` 且命令行提供 `--platform`；先加 `--dry-run` 检查参数，再查看球队脚本日志和退出码。 |
