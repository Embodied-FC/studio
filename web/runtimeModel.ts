export type TargetId = 'offline' | 'mujoco' | 'booster' | 'ros2' | 'roboverse'
export type RuntimeTarget = {
  id: TargetId; label: string; observe: string; control: string; pause: string; debug: string
  launch: boolean; attach: boolean; detail?: string; reason?: string
}
export type RuntimeState = {
  phase: 'idle' | 'starting' | 'running' | 'attached' | 'stopping' | 'ended' | 'error'
  target: string; detail?: string; pid?: number; mode?: 'launch' | 'attach'; paused?: boolean
}
export type RuntimeInfo = { targets?: RuntimeTarget[]; state?: RuntimeState }
type Point3 = [number, number, number]
export type SpectatorState =
  | { phase: 'idle' | 'connecting' }
  | { phase: 'error'; detail: string }
  | { phase: 'live'; frame: {
      simTime: number; generation: number; ball: { position: Point3; velocity: Point3 | null } | null
      seats: { id: string; team: number; player: number | null; position: Point3; yaw: number }[]
    } }

export const engaged = (state?: RuntimeState) =>
  !!state && ['starting', 'running', 'attached', 'stopping'].includes(state.phase)

export const phaseLabel = {
  idle: '空闲', starting: '连接中', running: '运行中', attached: '已附加',
  stopping: '结束中', ended: '已结束', error: '运行出错'
}
