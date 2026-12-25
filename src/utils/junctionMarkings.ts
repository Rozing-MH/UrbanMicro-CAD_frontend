import * as THREE from 'three'
import { crosswalkDepth } from '@/services/crosswalks'
import { laneLayout } from './roadProfiles'
import type { JunctionLayout } from '@/services/junctionGeometry'
import { cutAt, type RoadSection } from '@/services/roadElevation'
import type { RoadNode, RoadSegment } from '@/types/road-network'

export function interval(sections: RoadSection[], from: number, to: number) {
  return [cutAt(sections,from), ...sections.filter(s => s.arc > from && s.arc < to), cutAt(sections,to)]
}

/** 只给信控入口画停止线。以切口为零点，短段两端各自最多占用半段。 */
export function stopLine(seg: RoadSegment, sections: RoadSection[], start: boolean, crossing = false) {
  const length = sections[sections.length-1].arc
  const inset = crossing ? crosswalkDepth(length) : 0
  if (length / 2 - inset < 1) return
  const slice = start ? interval(sections, inset + .5, inset + .9)
    : interval(sections, length - inset - .9, length - inset - .5)
  const { centers } = laneLayout(seg.profile)
  const positions: number[] = [], indices: number[] = []
  seg.profile.lanes.forEach((lane,i) => {
    if (lane.direction === (start ? 'FORWARD' : 'BACKWARD')) return
    const w = lane.width/2 - .16
    const base = positions.length/3
    for (const [j,s] of slice.entries()) {
      for (const d of [centers[i]+w,centers[i]-w]) {
        positions.push(s.x+s.nx*d,s.z+.034,s.y+s.ny*d)
      }
      if (j) {
        const a = base+2*j
        indices.push(a-2,a,a-1, a-1,a,a+1)
      }
    }
  })
  if (!positions.length) return
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3))
  geometry.setIndex(indices)
  return geometry
}

/** 对向路臂的分向线延伸至路口内。每一划都落在切口与中心组成的同一块坡面三角形上。 */
export function guideLines(node: RoadNode, layout: JunctionLayout, segments: Map<string,RoadSegment>) {
  const positions: number[] = []
  if (layout.arms.length < 3) return
  for (const arm of layout.arms) {
    const {section:s, heading} = arm
    if (!layout.arms.some(other => Math.cos(heading-other.heading) < -.9)) continue
    const {profile} = segments.get(arm.id)!
    const split = profile.lanes.findIndex((l,i,lanes) => i > 0 && l.direction !== lanes[i-1].direction)
    if (split < 1) continue
    const {centers, medianWidth} = laneLayout(profile)
    const offset = centers[split] - (profile.lanes[split].width+medianWidth)/2
    const {position:p, elevation} = node
    const dx = s.x+s.nx*offset-p.x, dy = s.y+s.ny*offset-p.y
    const length = Math.hypot(dx,dy)
    const point = (arc: number, side: number) => {
      const t = arc/length
      // 限制宽度，避免越出三角形的两条径向边。
      const d = side*Math.min(.075,t*(arm.width-Math.abs(offset)))
      return [p.x+t*dx+s.nx*d, elevation+t*(s.z-elevation)+.03, p.y+t*dy+s.ny*d]
    }
    for (let end=length-.35; end>1.8; end-=2.4) {
      const start = Math.max(1,end-1.2)
      const a = point(start,-1), b = point(start,1), c = point(end,-1), d = point(end,1)
      positions.push(...a,...b,...c,...c,...b,...d)
    }
  }
  if (!positions.length) return
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions,3))
}
