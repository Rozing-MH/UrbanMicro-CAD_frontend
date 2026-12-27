import type { MeshData, Point2D, RoadNode, RoadSegment } from '@/types/road-network'
import type { JunctionLayout } from './junctionGeometry'
import { cutAt, type RoadSection } from './roadElevation'
import { laneLayout } from '@/utils/roadProfiles'

type Arm = JunctionLayout['arms'][number]
export interface Transition {
  entry: Arm
  through: Arm
  branches: Arm[]
  edge: number
}

type Path = Omit<Arm,'section'> & { sections: RoadSection[]; length: number }

// 从两条同轴主路和左右平行匝道恢复渐变段。普通十字口和手调切口仍走通用布局。
export function transitionLayout(node: RoadNode, roads: Map<string,RoadSegment>, paths: Path[]): JunctionLayout | undefined {
  if (paths.length !== 4 || node.tangentHandles?.length) return
  const main = paths.filter(p=>(roads.get(p.id)?.profile?.lanes?.length ?? 0) >= 2)
  const ramps = paths.filter(p=>roads.get(p.id)?.profile?.lanes?.length === 1 && p.sections.length >= 7)
  if (main.length !== 2 || ramps.length !== 2 || main[0].width !== main[1].width) return
  const branches = ramps.map(p => ({...p,section:p.sections.at(p.start ? 2 : -3)!}))
  const origin = node.position
  const s = branches[0].section, sign = branches[0].start ? 1 : -1
  const dx = sign*s.ny, dy = -sign*s.nx
  const along = (v: Point2D) => (v.x-origin.x)*dx + (v.y-origin.y)*dy
  const across = (v: Point2D) => (v.y-origin.y)*dx - (v.x-origin.x)*dy
  const reach = along(s)
  if (reach < 12 || main.some(p => reach > .46*p.length) ||
    branches.some(p => (p.start ? p.section.arc : p.length-p.section.arc) > .46*p.length)) return
  branches.sort((a,b)=>across(a.section)-across(b.section))
  if (branches.some((b,i) => Math.abs(along(b.section)-reach) > 1e-5 ||
    Math.abs(b.section.nx*dx+b.section.ny*dy) > 1e-6 ||
    (i?1:-1)*across(b.section) < main[0].width+b.width+.1)) return
  const [entry,through] = main.map(p=>({...p,section:cutAt(p.sections,p.start?reach:p.length-reach)}))
    .sort((a,b)=>along(a.section)-along(b.section))
  if (Math.abs(along(entry.section)+reach)>1e-5 || Math.abs(along(through.section)-reach)>1e-5 ||
    [entry,through].some(p=>Math.abs(across(p.section))>1e-5 || Math.abs(p.section.z-node.elevation)>1e-5)) return
  const {start,end,medianWidth} = laneLayout(roads.get(through.id)!.profile)
  const from = laneLayout(roads.get(entry.id)!.profile)
  if (from.start !== start || from.end !== end || from.medianWidth !== medianWidth) return
  if (Math.abs(start+end)>1e-5 || end>=through.width) return
  const arms = [entry,branches[0],through,branches[1]]
  const pairs = arms.map(a => [-1,1].map(side => {
    const r = a.width*(a.start?side:-side)
    return {x:a.section.x+a.section.nx*r,y:a.section.y+a.section.ny*r}
  }))
  const vertices = pairs.flatMap(([a,b],i) => {
    const c = pairs[(i+1)%4][0]
    return [a,b,{x:(b.x+c.x)/2,y:(b.y+c.y)/2}]
  })
  if (node.polygonVertices.length === vertices.length &&
    vertices.some((v,i)=>i%3===2 && Math.hypot(v.x-node.polygonVertices[i].x,v.y-node.polygonVertices[i].y)>1e-5)) return
  return {arms,vertices,transition:{entry,through,branches,edge:end}}
}

const intervals = 40
export function transitionRows(fork: Transition, side: number) {
  const a = fork.entry.section, b = fork.through.section
  const branch = fork.branches[side<0?0:1]
  const length = Math.hypot(b.x-a.x,b.y-a.y)
  const nx = side*(a.y-b.y)/length, ny = side*(b.x-a.x)/length
  const half = fork.through.width, edge = fork.edge
  const full = Math.hypot(branch.section.x-b.x,branch.section.y-b.y)+branch.width
  return Array.from({length:intervals+1},(_,i)=>{
    const t = i/intervals, f = t*t*(3-2*t)
    const outer = half+(full-half)*f
    const inner = outer-2*branch.width*f
    const border = outer-(half-edge)*(1-f)
    const height = (branch.section.z-a.z)*t**3
    function point(d: number,lift=0) {
      const z = !t ? 0 : height*Math.min(1,Math.max(0,(d-half)/(inner-half)))
      return [a.x+(b.x-a.x)*t+nx*d,a.z+z+lift,a.y+(b.y-a.y)*t+ny*d]
    }
    return {point,outer,inner,border,t}
  })
}

// 两侧分别铺设渐变带。主线保持水平，匝道纵坡只作用于外侧，四个端口全宽共边。
export function transitionSurface(fork: Transition): MeshData {
  const positions: number[] = [], indices: number[] = [], uvs: number[] = []
  for (const side of [-1,1]) {
    for (const {point,outer,inner,t} of transitionRows(fork,side)) {
      const base = positions.length/3
      for (const d of [0,fork.through.width,inner,outer]) {
        const p = point(d)
        positions.push(...p)
        uvs.push(p[0]/10,p[2]/10)
      }
      if (!t) continue
      for (let k=base;k<base+3;k++) {
        const face = t===1/intervals && k>base ? [k,k-3,k+1] : [k-4,k-3,k,k,k-3,k+1]
        indices.push(...(side<0 ? face.reverse() : face))
      }
    }
  }
  return {positions:new Float32Array(positions),indices:new Uint32Array(indices),
    normals:new Float32Array(positions.length),uvs:new Float32Array(uvs)}
}
