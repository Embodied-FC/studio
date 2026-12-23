import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { CodeXml, Columns2, FileCode2, Network, PanelLeft, PanelRight, RefreshCw } from 'lucide-react'
import { inIDE, request, subscribe } from './host'
import { Tool } from './kit'
import './workbench.css'

type Mode = 'blueprint' | 'split' | 'code'
type Asset = { id: string; name: string; path: string; kind: 'python' | 'xml'; active: boolean }

function ViewModes({ fail }: { fail: (message: string) => void }) {
  const [mode, setMode] = useState<Mode>('blueprint')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const update = (value: { mode: Mode }) => setMode(value.mode)
    const off = subscribe('viewMode', update)
    void request<{ mode: Mode }>('viewMode').then(update).catch(e => fail(e.message))
    return off
  }, [])
  async function switchTo(next: Mode) {
    setPending(true)
    try { setMode((await request<{ mode: Mode }>('viewMode', { mode: next })).mode) }
    catch (e) { fail((e as Error).message) }
    finally { setPending(false) }
  }
  return <div className="view-modes" role="group" aria-label="编辑视图">
    {([['blueprint', 'Blueprint', Network], ['split', 'Split', Columns2], ['code', 'Code', CodeXml]] as const)
      .map(([id, label, Icon]) => <Tool key={id} title={label} aria-pressed={mode === id}
        disabled={pending} onClick={() => switchTo(id)}><Icon/><span>{label}</span></Tool>)}
  </div>
}

export function ProjectAssets({ children, create }: { children: ReactNode; create?: ReactNode }) {
  const [assets, setAssets] = useState<Asset[]>([])
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!inIDE) return
    let current = true
    setError('')
    request<Asset[]>('projectAssets').then(items => {
      if (current) setAssets(items.filter(item => !item.active))
    }).catch(e => { if (current) setError(e.message) })
    return () => { current = false }
  }, [revision])
  return <>
    <div className="section-head">蓝图资产<div className="spacer"/>
      {inIDE && <Tool title="刷新项目资产" onClick={() => refresh(v => v + 1)}><RefreshCw/></Tool>}
      {create}
    </div>
    <div className="assets">
      {children}
      {error && <p role="alert">{error}</p>}
      {assets.map(item => <button className="asset project-asset" key={item.id} title={item.path}
        onClick={() => request('openAsset', { id: item.id }).catch(e => setError(e.message))}>
        <FileCode2/><span>{item.name}</span><small>{item.kind}</small>
      </button>)}
    </div>
  </>
}

function usePanelState() {
  const [left, setLeft] = useState(innerWidth >= 1020)
  const [right, setRight] = useState<boolean>()
  useEffect(() => {
    const library = matchMedia('(max-width: 1019px)')
    const inspector = matchMedia('(max-width: 779px)')
    const foldLeft = () => { if (library.matches) setLeft(false) }
    // A source jump can narrow the editor while its selected node is being edited.
    const foldRight = () => { if (inspector.matches) setRight(previous => previous ?? false) }
    library.addEventListener('change', foldLeft)
    inspector.addEventListener('change', foldRight)
    return () => {
      library.removeEventListener('change', foldLeft)
      inspector.removeEventListener('change', foldRight)
    }
  }, [])
  return { left, right, setLeft, setRight }
}

const PanelsContext = createContext<ReturnType<typeof usePanelState> | null>(null)
export function usePanels() {
  const panels = useContext(PanelsContext)
  if (!panels) throw new Error('Missing blueprint workbench')
  return panels
}

export function Workbench({ children }: { children: ReactNode }) {
  const panels = usePanelState()
  return <PanelsContext.Provider value={panels}>{children}</PanelsContext.Provider>
}

type Panels = {
  className: string; busy?: boolean; tools: ReactNode; runtime: ReactNode; sidebar: ReactNode
  children: ReactNode; inspector: ReactNode; status: ReactNode; overlays?: ReactNode
  graphTools: ReactNode; showInspector?: boolean; onToggleInspector?: () => void
}

export function AssetPanels({ className, busy, tools, runtime, sidebar, children, inspector, status, overlays,
  graphTools, showInspector, onToggleInspector }: Panels) {
  const { left, right, setLeft, setRight } = usePanels()
  const visible = showInspector ?? right ?? innerWidth >= 780
  const [error, setError] = useState('')
  return <div className={`studio ${className} ${left ? 'left' : ''} ${visible ? 'right' : ''}`} aria-busy={busy}>
    <header>
      <div className="brand"><span className="brand-logo" aria-hidden="true"/><b>EFC <span>Studio</span></b></div>
      {tools}
      {inIDE && <ViewModes fail={setError}/>}
      {runtime}
    </header>
    <aside className="sidebar">{sidebar}</aside>
    <main>
      <div className="graph-head">
        <Tool title="节点库" aria-pressed={left} onClick={() => {
          setLeft(!left); if (innerWidth < 780) setRight(false)
        }}><PanelLeft/></Tool>
        {graphTools}
        <Tool title="切换检查器" aria-pressed={visible} onClick={() => {
          onToggleInspector?.(); setRight(!visible); if (innerWidth < 780) setLeft(false)
        }}><PanelRight/></Tool>
      </div>
      {children}
    </main>
    <aside className="inspector">{inspector}</aside>
    <footer>{status}</footer>
    {overlays}
    {error && <button role="alert" className="toast" onClick={() => setError('')}>{error}</button>}
  </div>
}
