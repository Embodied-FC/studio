export const intents: Record<string, string> = {
  find: '#8791a5', chase: '#4acdb3', pass: '#c49bf7', shoot: '#ff9663',
  dribble: '#dab960', assist: '#649ff2', hold: '#e16c82', guard: '#7297ec',
}
export const intentNames: Record<string, string> = {
  find: 'Find Ball', chase: 'Chase', pass: 'Pass', shoot: 'Shoot', dribble: 'Dribble',
  assist: 'Assist', hold: 'Hold', guard: 'Guard',
}
export const show = (v: unknown): string => Array.isArray(v) ? v.map(show).join(', ')
  : v === undefined ? '—' : typeof v === 'number' ? `${Number(v.toFixed(3))}` : String(v)
export const key = (graph: string, node: string) => JSON.stringify([graph, node])
export const color = (action: string) => intents[action] ?? '#9598a3'
export const pretty = (action: string) => intentNames[action] || action || '—'
export function download(file: string, contents: unknown) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }))
  a.download = file
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
