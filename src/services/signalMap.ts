import type { Lane, RoadNode, RoadSegment, TurnDirection } from '@/types/road-network'
import type { SignalStep } from '@/types/traffic-rule'
import { laneEnds, turnLabel, type Junction } from './laneMovements'
import { signalSides, allowsMovement, signalConflicts } from './signalPlan'

export interface SignalExit {
  lane:Lane
  direction:TurnDirection
  label:string
  matches:boolean
}
export interface SignalLane {
  lane:Lane
  label:string
  exits:SignalExit[]
  enabled:boolean
  checked:boolean
}
export interface SignalArm {
  segmentId:string
  side:string
  lanes:SignalLane[]
}

// 与仿真共用已经解析的有向车道连接。只在当前步阶放行的方向上显示绿灯。
export function signalApproaches(node:RoadNode, segments:Map<string,RoadSegment>,
  lanesBySegment:(id:string)=>Lane[], junction:Junction|undefined, step:SignalStep) {
  const sides = signalSides(node,segments)
  const arms:SignalArm[] = []
  const active = new Set(step.greenLanes)
  for (const [segmentId,side] of sides) {
    const segment = segments.get(segmentId)!
    const lanes:SignalLane[] = []
    for (const lane of lanesBySegment(segmentId)) {
      if (!laneEnds(lane,segment,true).includes(node.id)) continue
      const exits:SignalExit[] = []
      const row = junction?.incoming.get(lane.id)
      for (const m of row?.movements ?? []) {
        const target = junction?.outgoing.get(m.link.toLaneId)
        if (!target || m.banned || m.excluded || !sides.has(target.segmentId)) continue
        exits.push({lane:target,direction:m.direction,
          label:turnLabel[m.direction]+'至'+sides.get(target.segmentId)+' '+(target.index+1)+' 道',
          matches:allowsMovement(step,m.direction==='LEFT' || m.direction==='U_TURN')})
      }
      lanes.push({lane,label:side+' '+(lane.index+1)+' 道驶入',exits,
        enabled:exits.some(e=>e.matches),checked:active.has(lane.id)})
    }
    if (lanes.length) arms.push({segmentId,side,lanes})
  }
  const conflict = junction && signalConflicts(node.id,segments,junction)
  const selected = arms.flatMap(a=>a.lanes).filter(l=>l.checked && l.enabled)
  let warning = ''
  if (conflict) {
    for (const [i,a] of selected.entries()) {
      const b = selected.slice(i+1).find(b=>conflict(a.lane.id,b.lane.id,step))
      if (!b) continue
      warning = a.label+' 与 '+b.label+' 存在冲突，请检查规则'
      break
    }
  }
  return {arms,warning}
}

export interface PanelBox { x:number; y:number; w:number; h:number }

// 从各进口沿屏幕投影向路外放置，避开路口中心、顶栏与已有面板。角度相近时向两侧错开。
export function placeSignalPanel(anchor:{x:number;y:number}, center:{x:number;y:number},
  w:number, h:number, width:number, height:number, placed:PanelBox[], ports:{x:number;y:number}[]) {
  const dx = anchor.x-center.x, dy = anchor.y-center.y
  const angle = Math.atan2(dy,dx)
  const clearance = Math.abs(Math.cos(angle))*w/2+Math.abs(Math.sin(angle))*h/2+20
  const radius = Math.max(Math.hypot(dx,dy)+clearance,Math.min(width,height)*.32)
  let best:PanelBox | undefined
  let cost = Infinity
  for (const turn of [0,.28,-.28,.56,-.56,.9,-.9,1.4,-1.4,2,-2,Math.PI]) {
    for (const shift of [0,60,-60,120]) {
      const d = radius+shift
      const x = Math.max(6,Math.min(width-w-6,center.x+d*Math.cos(angle+turn)-w/2))
      const y = Math.max(60,Math.min(height-h-52,center.y+d*Math.sin(angle+turn)-h/2))
      const cx = x+w/2, cy = y+h/2
      const overlap = placed.some(p=>x<p.x+p.w+6 && x+w+6>p.x && y<p.y+p.h+6 && y+h+6>p.y)
      const blocks = Math.abs(cx-center.x)<w/2+42 && Math.abs(cy-center.y)<h/2+42
      const coversPort = ports.some(p=>Math.abs(cx-p.x)<w/2+12 && Math.abs(cy-p.y)<h/2+12)
      const score = (overlap?10000:0)+(blocks?1500:0)+(coversPort?500:0)+Math.abs(turn)*130+Math.abs(shift)*.5+
        Math.hypot(cx-anchor.x,cy-anchor.y)*.25
      if (score<cost) {
        best = {x,y,w,h}
        cost = score
      }
    }
  }
  return best!
}
