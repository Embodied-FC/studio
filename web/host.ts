declare function acquireVsCodeApi(): { postMessage: (message: unknown) => void }
const api = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null
export const inIDE = !!api
let serial = 0
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
const events = new EventTarget()
if (api) window.addEventListener('message', ({ data }) => {
  if (data.event) {
    events.dispatchEvent(new CustomEvent(data.event, { detail: data }))
    return
  }
  const p = pending.get(data.id)
  if (!p) return
  pending.delete(data.id)
  if (data.error) p.reject(Error(data.error))
  else p.resolve(data.result)
})

export function subscribe<T>(name: string, receive: (data: T) => void) {
  const handler = (e: Event) => receive((e as CustomEvent<T>).detail)
  events.addEventListener(name, handler)
  return () => events.removeEventListener(name, handler)
}

export function request<T>(method: string, data?: unknown, id = ++serial): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!api) return reject(Error('No IDE host'))
    pending.set(id, { resolve, reject })
    api.postMessage({ id, method, data })
  })
}
