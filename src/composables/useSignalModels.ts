import * as THREE from 'three'
import type { Ref } from 'vue'
import type { RoadNode, RoadSegment } from '@/types/road-network'
import type { Junction } from '@/services/laneMovements'
import type { JunctionLayout } from '@/services/junctionGeometry'
import type { SignalFrame } from '@/types/simulation'
import { laneLayout } from '@/utils/roadProfiles'
import { coloredParts } from '@/utils/modelGeometry'
import { roadSections } from '@/services/roadElevation'
import type { SignalStep } from '@/types/traffic-rule'
import { allowsMovement } from '@/services/signalPlan'

const colors = [0xff2222,0xffdd00,0x00ee44].map(c=>new THREE.Color(c))
const off = new THREE.Color(0x29343a)
const arrow = new THREE.Shape()
arrow.moveTo(-.23,0)
for (const [x,y] of [[-.02,.2],[-.02,.075],[.19,.075],[.19,-.075],[-.02,-.075],[-.02,-.2]]) arrow.lineTo(x,y)
arrow.closePath()

export function useSignalModels(scene: Ref<THREE.Scene | null>) {
  const groups = new Map<string,THREE.Group>()
  const cache = new Map<string,{layout:JunctionLayout; directions:string}>()
  const frameMaterial = new THREE.MeshStandardMaterial({vertexColors:true})
  const lensMaterial = new THREE.MeshBasicMaterial({vertexColors:true})
  const updates = new Map<string,(step: SignalStep | undefined,phase: SignalFrame['phase'])=>void>()

  function remove(id: string) {
    const group = groups.get(id)
    if (!group) return
    group.removeFromParent()
    for (const mesh of group.children) if (mesh instanceof THREE.Mesh) mesh.geometry.dispose()
    groups.delete(id)
    cache.delete(id)
    updates.delete(id)
  }

  function rebuild(node: RoadNode, layout: JunctionLayout | undefined, roads: Map<string,RoadSegment>, junction?: Junction) {
    const directions = Array.from(junction?.incoming.values() ?? [],row =>
      [row.lane.id,...row.movements.filter(m=>!m.banned && !m.excluded).map(m=>m.direction)].join(':')).join('|')
    const last = cache.get(node.id)
    if (layout && last?.layout===layout && last.directions===directions) return
    remove(node.id)
    if (!scene.value) return
    const frame = coloredParts(), lenses = coloredParts()
    const heads: {laneId:string; arm:string; left:boolean; lamps:{start:number;count:number}[]; active:number}[] = []
    for (const id of node.connectedSegmentIds) {
      const seg = roads.get(id)
      if (!seg) continue
      const start = seg.startNodeId === node.id
      const incoming = seg.profile.lanes.map((l,i)=>({l,i})).filter(({l})=>l.direction !== (start?'FORWARD':'BACKWARD'))
      if (!incoming.length) continue
      const s = layout?.arms.find(a=>a.id===id)?.section ?? roadSections(seg.centerLine,seg.elevation).at(start?0:-1)!
      const sign = start ? 1 : -1
      const yaw = Math.atan2(sign*s.ny,-sign*s.nx)
      const place = (g: THREE.BufferGeometry,x:number,y:number,z=0) =>
        g.translate(x,y,z).rotateY(yaw).translate(s.x,s.z,s.y)
      const centers = laneLayout(seg.profile).centers
      // 局部 +X 是驾驶员右侧。立杆落在右侧步道内，零路肩时移到路外。
      const walk = start ? seg.profile.sidewalk?.leftWidth : seg.profile.sidewalk?.rightWidth
      const pole = seg.profile.totalWidth/2 + (walk && walk>=.8 ? .4-walk : .32)
      const reach = Math.min(...incoming.map(({i})=>-sign*centers[i]))-.82
      frame.add(place(new THREE.CylinderGeometry(.10,.16,6.5,8),pole,3.25),0xb0bcca)
      frame.add(place(new THREE.BoxGeometry(pole-reach,.16,.16),(reach+pole)/2,6.32),0xb0bcca)
      for (const {i} of incoming) {
        const row = junction && [...junction.incoming.values()].find(r=>r.lane.segmentId===id && r.lane.index===i)
        const laneId = row?.lane.id ?? id+':lane:'+i
        const turns = row?.movements.filter(m=>!m.banned && !m.excluded).map(m=>m.direction) ?? []
        const left = turns.includes('LEFT') || turns.includes('U_TURN')
        const round = !left || turns.includes('STRAIGHT') || turns.includes('RIGHT')
        const faces = [...(left?[true]:[]),...(round?[false]:[])]
        faces.forEach((isArrow,k)=>{
          const x = -sign*centers[i] + (k-(faces.length-1)/2)*.73
          const tilt = -.48
          // 悬臂横杆下方的灯箱朝向进口，稍向上倾以便在编辑视角辨认。
          frame.add(place(new THREE.BoxGeometry(.67,1.91,.32).rotateX(tilt),x,5.49,.36),0x17202b)
          const lamps = [0,1,2].map(j=>{
            const lens = isArrow ? new THREE.ShapeGeometry(arrow) : new THREE.CircleGeometry(.225,16)
            return lenses.add(place(lens.translate(0,(1-j)*.58,.172).rotateX(tilt),x,5.49,.36),0x29343a)
          })
          heads.push({laneId,arm:id,left:isArrow,lamps,active:-1})
        })
      }
    }
    if (!heads.length) return
    const group = new THREE.Group()
    group.userData.nodeId = node.id
    const bulbs = new THREE.Mesh(lenses.build(),lensMaterial)
    bulbs.name = 'signal-lenses'
    bulbs.userData.heads = heads
    group.add(new THREE.Mesh(frame.build(),frameMaterial),bulbs)
    scene.value.add(group)
    groups.set(node.id,group)
    if (layout) cache.set(node.id,{layout,directions})
    const rgb = bulbs.geometry.attributes.color
    updates.set(node.id,(step,phase)=>{
      for (const head of heads) {
        const active = phase==='ALL_RED' || !step?.greenLanes.includes(head.laneId) || !allowsMovement(step,head.left)
          ? 0 : phase==='YELLOW' ? 1 : 2
        if (head.active===active) continue
        head.active = active
        head.lamps.forEach(({start,count},i)=>{
          const c = i===active ? colors[i] : off
          for (let j=start; j<start+count; j++) rgb.setXYZ(j,c.r,c.g,c.b)
        })
        rgb.needsUpdate = true
      }
    })
  }
  function dispose() {
    for (const id of groups.keys()) remove(id)
    frameMaterial.dispose()
    lensMaterial.dispose()
  }
  return {groups,rebuild,remove,updates,dispose}
}
