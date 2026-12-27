import * as THREE from 'three'
import type { JunctionLayout } from '@/services/junctionGeometry'
import type { RoadSegment } from '@/types/road-network'
import { laneLayout } from './roadProfiles'

type Arm = JunctionLayout['arms'][number]

function cornerEnd(arm: Arm, positive: boolean, roads: Map<string,RoadSegment>) {
  const {profile} = roads.get(arm.id)!
  const {start,end} = laneLayout(profile)
  const sign = positive === arm.start ? 1 : -1
  const width = Math.max(0,arm.width - (sign > 0 ? end : -start))
  const s = arm.section
  return {
    width, fraction:width/arm.width, curb:profile.sidewalk?.hasCurb ?? true,
    inward:new THREE.Vector3(-sign*s.nx,0,-sign*s.ny),
  }
}

/** 从 G03 扇形网格读取实际圆角和手柄高度，不另行拟合路口轮廓。 */
export function junctionWalks(layout: JunctionLayout, pavement: THREE.BufferGeometry, roads: Map<string,RoadSegment>) {
  const position = pavement.getAttribute('position')
  const ring = Array.from({length:position.count},(_,i) => new THREE.Vector3().fromBufferAttribute(position,i))
  const corners: THREE.Vector3[][] = []
  const center = ring[0]
  const walks: number[] = [], curbs: number[] = [], edges: number[] = []
  let first = 2
  for (const [i,arm] of layout.arms.entries()) {
    const next = (i+1)%layout.arms.length
    const a = cornerEnd(arm,true,roads), b = cornerEnd(layout.arms[next],false,roads)
    const end = layout.vertices[3*next]
    const outer = [ring[first]]
    let j = first+1
    for (; j<ring.length; j++) {
      outer.push(ring[j])
      if (ring[j].x === Math.fround(end.x) && ring[j].z === Math.fround(end.y)) break
    }
    if (!next) outer.push(ring[1])
    corners.push(outer)
    first = j+1
    // 匝道常为零路肩，在该端收尖，保留另一端的路缘与步道。
    if (a.fraction >= 1 || b.fraction >= 1) continue
    const rows = outer.map((p,k) => {
      const t = k/(outer.length-1)
      const blend = t*t*(3-2*t)
      const width = a.width*(1-blend)+b.width*blend
      const inward = outer[Math.min(k+1,outer.length-1)].clone().sub(outer[Math.max(0,k-1)])
      inward.set(-inward.z,0,inward.x).normalize()
      const q = k === 0 ? p.clone().addScaledVector(a.inward,a.width)
        : k === outer.length-1 ? p.clone().addScaledVector(b.inward,b.width)
        : p.clone().addScaledVector(inward,Math.min(width,p.distanceTo(center)*.75))
      const curb = Number(a.curb)*Number(a.width>0)*(1-blend)+Number(b.curb)*Number(b.width>0)*blend
      const lift = new THREE.Vector3(0,.012+.138*curb,0)
      const seam = q.clone().lerp(p,curb*Math.min(.18/Math.max(width,.001),.5))
      const normal = k===0 ? a.inward : k===outer.length-1 ? b.inward : inward
      return [p,p.clone().add(lift),seam.add(lift),q.clone().add(lift),q,normal]
    })
    const up = (p: THREE.Vector3,q: THREE.Vector3,r: THREE.Vector3) =>
      (q.z-p.z)*(r.x-p.x)-(q.x-p.x)*(r.z-p.z)
    if (rows.slice(1).some(([p,,,,q],k) =>
      up(rows[k][0],rows[k][4],p) < -1e-6 || up(p,rows[k][4],q) < -1e-6)) continue
    for (let k=1; k<rows.length; k++) {
      if (!a.width || !b.width) {
        // 沿匝道弯折的车行道边缘延续白色实线。
        const [,,,,p,u] = rows[k-1], [,,,,q,v] = rows[k]
        const s = p.clone().addScaledVector(u,.13), t = q.clone().addScaledVector(v,.13)
        for (const point of [p,s,q,q,s,t]) edges.push(point.x,point.y+.03,point.z)
        if (!a.width && !b.width) continue
      }
      for (let side=0; side<4; side++) {
        const points = side >= 2 && (a.curb || b.curb) ? curbs : walks
        if (side === 2 && !a.curb && !b.curb) continue
        const [u,v] = rows[k-1].slice(side), [w,x] = rows[k].slice(side)
        for (const p of [u,v,w,w,v,x]) points.push(p.x,p.y,p.z)
      }
    }
  }
  return {walks,curbs,edges,corners}
}
