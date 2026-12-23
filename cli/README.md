# EFC CLI

`efc` runs the Build, Package, Run, Play, Deploy and Publish workflow declared by
a robotics team's `efc.yaml`. It works independently of VS Code and requires Node.js 18 or newer.

From an EFC Studio source checkout, build and install the CLI package:

```sh
npm pack --workspace @embodied-fc/efc
npm install -g ./embodied-fc-efc-0.9.4.tgz
```

In a project you trust:

```sh
efc build
efc package --platform linux/arm64
efc run
efc play --arena localhost:8080
efc deploy --robot robot.example
efc publish
```

Use `efc --help` for invocation details. Add `--dry-run` to any command to show its
plan without running it. Pass `--project <path>`
to select a project directory or manifest; otherwise `efc` searches upward from
the current directory.

The project declares literal command arrays; the CLI invokes them without an
implicit shell, does not start any prerequisites, and returns the task's exit
code. Tasks are noninteractive. The Studio activity bar uses the same task
definitions and executor.

To use Studio's built-in Docker Buildx packaging, add this to `efc.yaml`:

```yaml
image:
  base: ubuntu:24.04
  platform: linux/arm64
  dependencies: [ros2-jazzy]
  entrypoint: ./start.sh
```

`efc package` uses `image.platform` by default. Either `linux/arm64` or
`linux/amd64` can be selected with `--platform`; building for another CPU may
require a builder that can run that architecture. The build loads a temporary
local image and verifies its platform and configured executable before replacing
`efc/<project-name>:linux-<architecture>`. It does not run the image or push it
to a registry. The tag uses a normalized project name, or the folder name
when `name` is omitted.

In generated mode Studio copies the project into `/app` and makes the named
entrypoint file executable. `ros2-jazzy` adds `ros-jazzy-ros-base` to Ubuntu
24.04; a ROS entrypoint script can source `/opt/ros/jazzy/setup.sh`. Studio
respects the root `.dockerignore` and always excludes Git metadata, virtual
environments, `runs` directories and common credential files from the
generated context. List any additional private files in `.dockerignore`.

For a custom build, replace `base` and `dependencies` with
`dockerfile: Dockerfile`, keeping `platform` and `entrypoint`. An absolute
`entrypoint` names a path in the image; a relative one is resolved under
`/app`. Set the matching `ENTRYPOINT` in exec form in your Dockerfile.
Custom builds use their own Docker ignore rules.

An explicit `tasks.package` always wins and keeps its existing requirement for
`--platform`. When neither `tasks.package` nor `image` is configured, packaging
is unavailable. A dry run for built-in packaging shows the build and inspect
arguments, including the generated Dockerfile when applicable.

`efc lab --help` 使用 [Studio 训练后端](../lab/README.md)，无需球队清单。优先使用 `EFC_LAB_PYTHON` 指定的解释器，其次是源码树的 `lab/.venv`，最后是系统 Python。
