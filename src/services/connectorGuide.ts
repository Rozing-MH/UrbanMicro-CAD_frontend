import type { Point2D, RoadNode } from '@/types/road-network'
import type { RoadSection } from './roadElevation'

interface Port {
  point: Point2D
  outward: Point2D
  elevation: number
}

export function lanePort(s: RoadSection, offset: number, start: boolean): Port {
  const sign = start ? 1 : -1
  return {
    point: { x: s.x + s.nx * offset, y: s.y + s.ny * offset },
    outward: { x: sign * s.ny, y: -sign * s.nx }, elevation: s.z,
  }
}

/** 工具与仿真共用切口处的车道中心和向内切向。旧工程的半程拾取点不参与寻迹。 */
export function connectorControls(node: RoadNode, from: Port, to: Port) {
  const handle = (a: Port) => {
    const d = .65 * Math.hypot(a.point.x - node.position.x, a.point.y - node.position.y)
    return { x: a.point.x - a.outward.x * d, y: a.point.y - a.outward.y * d, z: node.elevation ?? 0 }
  }
  return [{ ...from.point, z: from.elevation }, handle(from), handle(to), { ...to.point, z: to.elevation }]
}

export function connectorGuide(node: RoadNode, from: Port, to: Port) {
  const [a,b,c,d] = connectorControls(node,from,to)
  function point(t: number) {
    const u = 1-t
    const value = (k: keyof typeof a) => u**3*a[k] + 3*t*u*u*b[k] + 3*t*t*u*c[k] + t**3*d[k]
    return {x:value('x'),y:value('y'),z:value('z')}
  }
  // 按弧长反查参数，避免等参数插值在两端加速。直接在原曲线上求点和切向。
  const arcs = [0]
  let prev = a
  const size = 64
  for (let i=1;i<=size;i++) {
    const p = point(i/size)
    arcs.push(arcs[i-1]+Math.hypot(p.x-prev.x,p.y-prev.y))
    prev = p
  }
  const length = arcs[size]
  function sample(fraction: number) {
    const arc = Math.min(1,Math.max(0,fraction))*length
    let lo = 0, hi = size
    while (hi-lo>1) {
      const mid = (lo+hi) >>> 1
      if (arcs[mid]<arc) lo = mid
      else hi = mid
    }
    const t = (lo+(arc-arcs[lo])/(arcs[hi]-arcs[lo] || 1))/size
    const u = 1-t
    const tangent = (k: keyof typeof a) => u*u*(b[k]-a[k])+2*t*u*(c[k]-b[k])+t*t*(d[k]-c[k])
    const dx = tangent('x'), dy = tangent('y')
    return {...point(t), heading:Math.atan2(dy,dx), pitch:Math.atan2(tangent('z'),Math.hypot(dx,dy))}
  }
  return {sample,length}
}

export interface GuideTracker {
  id: string
  heading: number
  error: number
  integral: number
}

/** 车头约束在曲线上，PID 跟踪切向角，跨 ±π 时取短弧。 */
export function trackHeading(previous: GuideTracker | undefined, id: string, target: number, dt: number): GuideTracker {
  if (previous?.id !== id || dt<=0) return { id, heading:target, error:0, integral:0 }
  const wrap = (a: number) => Math.atan2(Math.sin(a),Math.cos(a))
  const error = wrap(target-previous.heading)
  const integral = Math.min(.1,Math.max(-.1,previous.integral+error*dt))
  const rate = 9*error + .5*integral + .05*wrap(error-previous.error)/dt
  // 限制航向滞后与超调，短弯和低帧率也不能指向另一出口。
  const delta = Math.sign(error)*Math.min(Math.abs(error),Math.max(Math.abs(error)-.06,Math.sign(error)*rate*dt))
  return { id, heading:wrap(previous.heading+delta), error, integral }
}
