# 球队容器 · 打包入门

这是一个可直接构建、运行后打印消息并退出的容器示例，还不是 Arena 球员。将球队程序及其依赖加入项目，并修改 `start.sh` 启动程序，再接入 Arena 要求的通信协议。

在 EFC Studio 的团队项目视图中选择 **Package**，或运行 `efc package --platform linux/arm64`，即可使用 `efc.yaml` 中的配置构建镜像。构建需要本地 Docker 和支持目标平台的构建环境。
