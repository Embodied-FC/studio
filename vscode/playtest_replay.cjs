const { stat } = require('node:fs/promises')
const { isAbsolute, join } = require('node:path')

const command = 'brainStudio.rerunPlaytestFromReplay'

function parseTime(text) {
  const value = text.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) ? seconds : undefined
}

function registerPlaytestReplay(vscode, context, { launch, getLastMatchDir }) {
  const { window } = vscode
  let pending = false
  context.subscriptions.push(vscode.commands.registerCommand(command, async selection => {
    if (pending) return false
    pending = true
    try {
      let matchDir, simTime
      if (selection === undefined) {
        const recent = getLastMatchDir?.()
        const [folder] = await window.showOpenDialog({
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
          title: '选择已完成比赛的录像目录',
          openLabel: '选择录像',
          defaultUri: recent ? vscode.Uri.file(recent) : undefined,
        }) || []
        if (!folder) return false
        if (folder.scheme !== 'file') throw Error('请选择本地比赛录像')
        matchDir = folder.fsPath
        const manifest = await stat(join(matchDir, 'manifest.json')).catch(() => undefined)
        if (!manifest?.isFile()) throw Error('录像尚未完成，或目录中没有 manifest.json')
        const text = await window.showInputBox({
          title: '从录像重建测试场景',
          prompt: '输入录像中的仿真时间（秒）',
          placeHolder: '例如 12.4；0 表示从第一帧开始',
          validateInput: value => parseTime(value) === undefined ? '请输入非负秒数' : undefined,
        })
        if (text === undefined) return false
        simTime = parseTime(text)
      } else {
        ({ matchDir, simTime } = selection ?? {})
      }
      if (typeof matchDir !== 'string' || !isAbsolute(matchDir) ||
          !Number.isFinite(simTime) || simTime < 0) throw Error('回放位置无效')
      return (await launch({ replayFrom: matchDir, replayTime: simTime })) !== false
    } catch (error) {
      void window.showErrorMessage(`EFC Studio · ${error.message || String(error)}`)
      return false
    } finally {
      pending = false
    }
  }))
}

module.exports = { registerPlaytestReplay }
