'use strict'

const { isAbsolute, join } = require('node:path')

function jobRoot(settings, context) {
  const root = settings.get('jobRoot') || join(context.globalStorageUri.fsPath, 'jobs')
  if (!isAbsolute(root)) throw Error('请配置绝对路径 brainStudio.jobRoot')
  return root
}

module.exports = { jobRoot }
