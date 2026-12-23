const vscode = require('vscode')
const { randomBytes } = require('node:crypto')
const { registerExperimentalTrainers } = require('./experimental_trainers.cjs')
const { createExample, createProject, openInitialBlueprint } = require('./projects.cjs')
const { experiments } = require('./experiments.cjs')
const { registerSources } = require('./sources.cjs')
const { registerTeamProjects } = require('./team_project.cjs')
const { registerTrainingCenter } = require('./training_center.cjs')
const { registerPlaytests } = require('./playtest.cjs')
const { createPlaytestView, playtestBrowserUrl } = require('./playtest_view.cjs')
const { createBreakpointController, persistBreakpointHit, registerPlaytestBreakpointCommands } = require('./playtest_breakpoints.cjs')
const { registerPlaytestReplay } = require('./playtest_replay.cjs')
const { createRuntime } = require('./runtime.cjs')
const { assetKind, createWorkbench, sourceView, openBlueprint } = require('./workbench.cjs')

const editors = new Set()
const stopAll = () => Promise.all([...editors].map(stop => stop()))
let stopTraining = () => {}
let stopTeams = () => {}
let stopPlaytests = () => {}

function html(webview, media) {
  const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(media, file))
  const nonce = randomBytes(18).toString('base64')
  const local = webview.cspSource
  return `<!doctype html><html lang="zh-CN"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${local} 'unsafe-inline'; font-src ${local}; img-src ${local} data:; script-src 'nonce-${nonce}'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="${uri('main.css')}">
    </head><body style="margin:0;padding:0;background:#161719;color:#eee">
    <div id="root"></div><script nonce="${nonce}" src="${uri('main.js')}"></script></body></html>`
}

function activate(context) {
  const experiment = experiments(context)
  registerExperimentalTrainers(vscode, context)
  const media = vscode.Uri.joinPath(context.extensionUri, 'out/web')
  const bindRuntime = createRuntime(vscode, context, editors)
  const workbench = createWorkbench(vscode)
  const sources = registerSources(vscode, context, html, media, undefined, bindRuntime, workbench, experiment)
  stopTeams = registerTeamProjects(vscode, context)
  stopTraining = registerTrainingCenter(vscode, context)
  const playtestView = createPlaytestView(vscode, {
    extensionUri: context.extensionUri,
    onSelect: (id, seat) => playtests.selectSeat(id, seat),
    onRerun: (id, simTime) => {
      const ready = playtests.getSession()?.ready
      if (ready?.id === id) return vscode.commands.executeCommand('brainStudio.rerunPlaytestFromReplay',
        { matchDir: ready.matchDir, simTime })
    },
  })
  const playtests = registerPlaytests(vscode, context, {
    view: playtestView, browserUrl: playtestBrowserUrl,
    followTrace: sources?.followPlaytestTrace,
    createBreakpointController, persistBreakpointHit,
  })
  stopPlaytests = playtests.shutdown
  registerPlaytestBreakpointCommands(vscode, context, { getSession: playtests.getSession })
  registerPlaytestReplay(vscode, context, { launch: playtests.rerun, getLastMatchDir: playtests.getLastMatchDir })
  async function pickBlueprint() {
    return (await vscode.window.showOpenDialog({
      canSelectFiles: true, filters: { 'EFC Studio': ['py', 'xml'] }, openLabel: '打开蓝图'
    }))?.[0]
  }
  let creatingProject = false
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('brainStudio.home', { getChildren: () => [] }),
    vscode.commands.registerCommand('brainStudio.createProject', async () => {
      if (creatingProject) return
      creatingProject = true
      try {
        await createProject(vscode, context)
      } catch (error) {
        void vscode.window.showErrorMessage(`EFC Studio · ${error.message}`)
      } finally {
        creatingProject = false
      }
    }),
    vscode.commands.registerCommand('brainStudio.open', async uri => {
      // A title action can arrive with tab context instead of a resource during startup.
      const active = typeof uri?.path === 'string' ? uri : vscode.window.activeTextEditor?.document.uri
      if (uri != null && !active && vscode.window.tabGroups.activeTabGroup.activeTab?.input?.viewType === sourceView) return
      const target = active && assetKind(active) ? active : await pickBlueprint()
      if (target) await openBlueprint(vscode, target, vscode.ViewColumn.Active)
    }),
    vscode.commands.registerCommand('brainStudio.pickBlueprint', async () => {
      const target = await pickBlueprint()
      if (target) await openBlueprint(vscode, target, vscode.ViewColumn.Active)
    }),
    vscode.commands.registerCommand('brainStudio.createExample', () => createExample(vscode, context)),
    vscode.commands.registerCommand('brainStudio.runtimeGuide', async () => {
      const guide = await vscode.window.showQuickPick([
        { label: 'Starter Team 本地比赛与调试', file: 'playtest' },
        { label: 'Team Project 与 EFC CLI', file: 'team-project' },
        { label: '源码蓝图运行与调试', file: 'source-runtime' },
        { label: '从源码图到比赛程序', file: 'native-graphs' },
        { label: 'T2 原生运行与 ROS 2 观测', file: 't2-runtime' },
        { label: '训练中心与技能试跑', file: 'skill-training' },
        { label: 'T2 运动保护审计', file: 'robot-safety' }
      ], { title: 'EFC Studio · 本地指南' })
      if (!guide) return
      const uri = vscode.Uri.joinPath(context.extensionUri, 'out/docs', `${guide.file}.md`)
      await vscode.commands.executeCommand('markdown.showPreview', uri)
    }),
    vscode.commands.registerCommand('brainStudio.stop', () => Promise.all([stopAll(), playtests.stop()])),
  )
  void openInitialBlueprint(vscode, context).catch(error => {
    void vscode.window.showErrorMessage(`EFC Studio · 无法打开项目入口蓝图：${error.message}`)
  })
}

module.exports = { activate, deactivate: () => Promise.all([stopAll(), stopTraining(), stopTeams(), stopPlaytests()]) }
