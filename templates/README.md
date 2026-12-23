# Starter Team 模板快照

`starter-team/` 是 Starter Team 源码的项目模板快照，Studio 将它打包进 VSIX。「Starter Team · 射门试玩」会创建一份可编辑的副本，随项目保留 [Starter Team 的许可证](starter-team/LICENSE)，并打开 `efc_starter_team/strategy.py`。

改动先在 Starter Team 仓库完成，再从 Studio 根目录运行：

```sh
npm run sync:starter-template
npm run sync:starter-template -- --check
```

同步默认读取相邻的 `starter-team/`；其他位置可通过 `EFC_STARTER_TEAM_ROOT` 指定。提交快照与它对应的 Studio 改动，即可单独检出 Studio 构建相同的模板。需要增减文件时，更新 [`vscode/starter_template.cjs`](../vscode/starter_template.cjs) 中的文件清单。`gitignore.template` 在创建项目时恢复为 `.gitignore`。
