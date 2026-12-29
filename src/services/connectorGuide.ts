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
function connectorControls(node: RoadNode, from: Port, to: Port) {
  const handle = (a: Port) => {
    const d = .65 * Math.hypot(a.point.x - node.position.x, a.point.y - node.position.y)
    return { x: a.point.x - a.outward.x * d, y: a.point.y - a.outward.y * d, z: node.elevation ?? 0 }
  }
  return [{ ...from.point, z: from.elevation }, handle(from), handle(to), { ...to.point, z: to.elevation }]
}

// 取两条车道切线的交点，短侧确定圆弧半径，长侧剩余距离直行。
// 行车引导沿用大角度右转规则。匝道路缘、分界线可以向两侧弯折。
export function tangentArc(from: Port, to: Port, rightTurnOnly = false, trimRatio = 1) {
  // 曲路切口的法向经线性插值后可能不再是单位向量。
  const a = Math.hypot(from.outward.x,from.outward.y), b = Math.hypot(to.outward.x,to.outward.y)
  if (!a || !b) return
  const ux = -from.outward.x/a, uy = -from.outward.y/a
  const vx = to.outward.x/b, vy = to.outward.y/b
  const sin = ux*vy-uy*vx, cos = ux*vx+uy*vy
  const angle = Math.atan2(Math.abs(sin),cos)
  if (Math.abs(sin)<1e-5 || (rightTurnOnly && (angle<=Math.PI/4 || sin<0))) return
  const dx = to.point.x-from.point.x, dy = to.point.y-from.point.y
  const incoming = (dx*vy-dy*vx)/sin, outgoing = (ux*dy-uy*dx)/sin
  const trim = Math.min(incoming,outgoing)*trimRatio
  if (trim<=1e-5) return
  const radius = trim/Math.tan(angle/2)
  const before = incoming-trim, after = outgoing-trim
  const length = before+radius*angle+after
  const heading = Math.atan2(uy,ux)
  const sign = Math.sign(sin)
  function sample(fraction: number) {
    const t = Math.max(0,Math.min(1,fraction)), u = 1-t
    const s = t*length
    const turn = Math.max(0,Math.min(angle,(s-before)/radius))
    const along = Math.min(s,before)+radius*Math.sin(turn)
    const across = sign*radius*(1-Math.cos(turn))
    const tail = Math.max(0,s-(length-after))
    return {
      x:t===1 ? to.point.x : from.point.x+ux*along-uy*across+vx*tail,
      y:t===1 ? to.point.y : from.point.y+uy*along+ux*across+vy*tail,
      z:from.elevation*u+to.elevation*t, heading:heading+sign*turn,
    }
  }
  return {sample,length,radius}
}

export function connectorGuide(node: RoadNode, from: Port, to: Port) {
  const arc = tangentArc(from,to,true)
  if (arc) {
    const {length,radius} = arc
    const middle = node.elevation ?? 0
    const sample = (fraction:number) => {
      const t = Math.max(0,Math.min(1,fraction)), u = 1-t
      const z = u**3*from.elevation+3*u*t*middle+t**3*to.elevation
      const dz = 3*(u*u*(middle-from.elevation)+t*t*(to.elevation-middle))
      return {...arc.sample(t), z, pitch:Math.atan2(dz,length)}
    }
    // 横向加速度和角速度同时约束小半径弯道。速度单位 m/s。
    return {sample,length,turnSpeed:Math.min(Math.sqrt(2.2*radius),.6*radius)}
  }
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
  return {sample,length,turnSpeed:undefined}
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
