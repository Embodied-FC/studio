import { useState, type ButtonHTMLAttributes, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react'
import {
  Activity, ArrowRightLeft, Asterisk, BadgeHelp, Binary, Bot, BrainCircuit, ChevronDown, ChevronRight,
  CircleDot, Crosshair, Eye, Footprints, FunctionSquare, Gauge, GitBranch, GitFork, Hand,
  ListFilter, MapPin, MoveRight, Orbit, Plus, Search, Shapes, Shield,
  Target, Timer, Users, Variable, Workflow, Zap, type LucideIcon
} from 'lucide-react'

export function Tool({ title, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { title: string }) {
  return <button type="button" aria-label={title} title={title} {...props}>{children}</button>
}

export function NodeFrame({ accent, heading, leading, children, className, ...props }:
  Omit<HTMLAttributes<HTMLDivElement>, 'style'> & { accent: string; heading: ReactNode; leading?: ReactNode }) {
  return <div {...props} className={className ? `block ${className}` : 'block'} style={{ '--accent': accent } as CSSProperties}>
    {leading}<div className="block-title">{heading}</div>{children}
  </div>
}

const symbols: Record<string, LucideIcon> = {
  Behavior: Workflow, Decision: BrainCircuit, Skill: Orbit, Events: Zap, Flow: GitBranch, World: Crosshair,
  Math: FunctionSquare, Logic: Binary, State: Timer, Strategy: BrainCircuit, Skills: Footprints,
  Policy: Gauge, Debug: Eye, Tick: Zap, Ball: CircleDot, Team: Users, Match: Shield, Self: Bot,
  Branch: GitBranch, Switch: GitFork, Call: Workflow, Utility: ListFilter, Number: Variable, Less: ArrowRightLeft,
  Greater: ArrowRightLeft, Multiply: Asterisk, Add: Plus, Watch: Eye, Find: Search,
  Chase: Footprints, Assist: MapPin, Shoot: Target, Dribble: Orbit, Pass: MoveRight, Stop: Hand,
  Score: Activity,
}
export const symbol = (id: string) => Object.hasOwn(symbols, id) ? symbols[id] : Shapes
export const accents: Record<string, string> = {
  Behavior: '#69adff', Decision: '#bc98fd', Skill: '#f8bb73', Events: '#ff7c83', Flow: '#82baff',
  World: '#54dcc2', Math: '#77d6ee', Logic: '#fa88b1', State: '#ff9e82', Strategy: '#caa2ff',
  Skills: '#ffc279', Policy: '#f4bd66', Debug: '#b6bdce', Call: '#bd9bff',
}
export function Icon({ id, size = 16, tint }: { id: string; size?: number; tint?: string }) {
  const Glyph = symbol(id) ?? BadgeHelp
  return <Glyph size={size} color={tint ?? accents[id]} strokeWidth={1.8}/>
}
export function Fields({ title, children, extra }: { title: string; children: ReactNode; extra?: ReactNode }) {
  return <section className="fields"><div className="section-head">{title}{extra}</div>{children}</section>
}
export function Selector({ value, onChange, options, title }: {
  value: string; onChange: (s: string) => void; options: [string, string][]; title: string
}) {
  return <label className="select"><select aria-label={title} value={value} onChange={e => onChange(e.target.value)}>
    {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
  </select><ChevronDown size={13}/></label>
}
export function Numeric({ value, onChange, title, step = .05, min, max }: {
  value: number; onChange: (val: number) => void; title: string; step?: number; min?: number; max?: number
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return <input type="number" aria-label={title} step={step} min={min} max={max} value={draft ?? +value.toFixed(3)}
    onChange={e => {
      setDraft(e.target.value)
      if (e.target.value !== '' && Number.isFinite(+e.target.value) &&
        +e.target.value >= (min ?? -Infinity) && +e.target.value <= (max ?? Infinity)) onChange(+e.target.value)
    }} onBlur={() => setDraft(null)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}/>
}

export function LibraryGroup({ name, count, forced, children }: {
  name: string; count: number; forced: boolean; children: ReactNode
}) {
  const [expanded, setExpanded] = useState(['Flow', 'World', 'Math', 'Decision'].includes(name))
  const open = expanded || forced
  return <div>
    <button className="group" disabled={forced} aria-expanded={open} onClick={() => setExpanded(!expanded)}>
      {open ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}<Icon id={name} size={15}/>{name}<small>{count}</small>
    </button>
    {open && children}
  </div>
}
