import type { Lane, RoadNode, RoadSegment, TurnDirection } from '@/types/road-network'
import type { LaneConnector } from '@/types/traffic-rule'
import { approachPlan, isRampProfile, laneAnchors, laneLayout } from '@/utils/roadProfiles'
import { junctionLayout } from './junctionGeometry'
import type { Junction } from './laneMovements'

/** 只在方向明确的接缝和分合流口派生连接，保留手调的进口车道到目标路段的映射。 */
export function automaticLaneLinks(node: RoadNode, segments: Map<string,RoadSegment>, junction: Junction,
  turn: (id:string,a:RoadSegment,b:RoadSegment)=>TurnDirection, signal:boolean) {
  const links: LaneConnector[] = []
  if (node.controlMode==='ROUNDABOUT') return links
  const arms: RoadSegment[] = []
  for (const id of node.connectedSegmentIds) {
    const s = segments.get(id)
    if (!s || s.centerLine.length<2 || !s.profile?.lanes?.length) return links
    const end = s.centerLine[s.startNodeId===node.id ? 0 : s.centerLine.length-1]
    if (Math.hypot(end.x-node.position.x,end.y-node.position.y)>1e-4) return links
    arms.push(s)
  }
  const ramps = arms.filter(s=>isRampProfile(s.profile))
  const main = arms.filter(s=>!isRampProfile(s.profile))
  const anchors = new Map<string,ReturnType<typeof laneAnchors>>()
  function anchor(s: RoadSegment, lane: Lane) {
    if (!anchors.has(s.id)) anchors.set(s.id,laneAnchors(s))
    return anchors.get(s.id)![lane.index]
  }

  // 沿实际行驶方向从左至右排序，反向绘制时仍按物理车道对齐。
  function ordered(s: RoadSegment, incoming: boolean) {
    const travel = (s.endNodeId===node.id)===incoming ? 1 : -1
    const {centers} = laneLayout(s.profile)
    const lanes = incoming ? Array.from(junction.incoming.values(),r=>r.lane) : [...junction.outgoing.values()]
    return lanes.filter(l=>l.segmentId===s.id && l.direction!=='BOTH' && centers[l.index]!==undefined)
      .sort((a,b)=>travel*(centers[a.index]-centers[b.index]))
  }
  function connect(a: RoadSegment,b: RoadSegment,source:Lane,target:Lane) {
    const row = junction.incoming.get(source.id)!
    if (row.movements.some(m=>junction.outgoing.get(m.link.toLaneId)?.segmentId===b.id)) return
    links.push({
      id:'auto:'+JSON.stringify([node.id,source.id,target.id]),
      fromLaneId:source.id, toLaneId:target.id, fromAnchor:anchor(a,source), toAnchor:anchor(b,target),
    })
  }
  // 仅对选用偏心断面的进口按预设分配转向。多个同向出口时交给用户布线。
  if (!ramps.length && arms.length>=3) {
    for (const a of arms) {
      const plan = approachPlan(a.profile)
      if (!plan || plan.atStart!==(a.startNodeId===node.id)) continue
      const from=ordered(a,true)
      for (const direction of ['LEFT','STRAIGHT','RIGHT'] as const) {
        const exits=arms.filter(b=>a!==b && turn(node.id,a,b)===direction && ordered(b,false).length)
        if (exits.length!==1) continue
        const b=exits[0], to=ordered(b,false)
        const sources=from.filter((_,i)=>plan.turns[i]?.includes(direction))
        sources.forEach((lane,i)=>connect(a,b,lane,to[direction==='RIGHT'?to.length-1:Math.min(i,to.length-1)]))
      }
    }
    return links
  }
  if (signal || node.controlMode==='TRAFFIC_LIGHT') return links
  function pair(a: RoadSegment, b: RoadSegment, outside=false, dedicated=false) {
    let from = ordered(a,true), to = ordered(b,false)
    if (!from.length || !to.length) return
    const plan=approachPlan(b.profile)
    if (!outside && plan && plan.atStart!==(b.startNodeId===node.id) && from.length<to.length) {
      // 提前分道。新增左转道由内侧直行道分出，右转道由外侧分出。
      const left=plan.turns.filter(d=>d.includes('LEFT')).length
      to.forEach((lane,i)=>connect(a,b,from[Math.max(0,Math.min(i-left,from.length-1))],lane))
      return
    }
    if (outside) {
      // 只取与匝道等宽的最外侧若干道，双道匝道允许与单道主路分合流。
      const width = isRampProfile(a.profile) ? from.length : to.length
      from = from.slice(-width)
      to = to.slice(-width)
    }
    const count=dedicated ? Math.min(from.length,to.length) : Math.max(from.length,to.length)
    for (let i=0; i<count; i++) {
      const source = from[Math.min(i,from.length-1)], target = to[Math.min(i,to.length-1)]
      connect(a,b,source,target)
    }
  }

  if (arms.length===2) {
    const [a,b] = arms
    if (ramps.length!==2 && turn(node.id,a,b)!=='STRAIGHT') return links
    pair(a,b,ramps.length===1)
    pair(b,a,ramps.length===1)
  } else if (main.length===1) {
    const ramp=junctionLayout(node,segments)?.drawnRamp
    if (!ramp?.forward) return links
    // 切口由左向右。逆向车道按行驶方向反排，保证从中央向外依次对应。
    // 若进出口交错，无法无交叉地自动衔接，保留手工连接。
    const branches=ramp.branches
    if (branches.some((b,i)=>i && !b.start && branches[i-1].start)) return links
    for (const outward of [true,false]) {
      const trunk=ordered(main[0],outward)
      const group=branches.filter(b=>b.start===outward)
      if (!outward) group.reverse()
      const lanes=group.flatMap(b=>ordered(segments.get(b.id)!,!outward))
      if (!lanes.length || !trunk.length) continue
      const count=Math.max(lanes.length,trunk.length)
      for (let i=0;i<count;i++) {
        // 例如两道分成四道时，每道分别接相邻的两道。
        const a=trunk[Math.floor(i*trunk.length/count)],b=lanes[Math.floor(i*lanes.length/count)]
        const branch=segments.get(b.segmentId)!
        if (outward) connect(main[0],branch,a,b)
        else connect(branch,main[0],b,a)
      }
    }
  } else if (main.length===2) {
    const layout = junctionLayout(node,segments)
    if (!layout?.drawnRamp && !layout?.transition) return links
    const branches: {trunk:RoadSegment,branch:RoadSegment}[]=[]
    for (const branch of ramps) {
      // 与导流鼻并排的主路和匝道在节点同侧。分流来自另一臂，汇流驶入另一臂。
      const host = layout.drawnRamp?.connections.get(branch.id)?.host ?? layout.transition?.through
      const ramp = layout.arms.find(arm=>arm.id===branch.id)
      const trunk = main.find(m=>m.id!==host?.id)
      if (!host || !trunk || !ramp) continue
      // 单行匝道反向绘制时不能自动横穿主线中央分隔带。
      const h = host.section, r = ramp.section
      const side = ((r.x-h.x)*h.nx + (r.y-h.y)*h.ny) * (ramp.start===host.start ? 1 : -1)
      if (side<=0 && laneLayout(trunk.profile).medianWidth>0) continue
      branches.push({trunk,branch})
    }
    // 增减的外道恰好对应一支同向匝道时，内道逐一接续，外道专供分合流。
    for (const [a,b] of [[main[0],main[1]],[main[1],main[0]]]) {
      const delta=ordered(a,true).length-ordered(b,false).length
      const dedicated=delta!==0 && branches.some(({trunk,branch})=>
        trunk===(delta>0?a:b) && ordered(branch,delta<0).length===Math.abs(delta))
      pair(a,b,false,dedicated)
    }
    for (const {trunk,branch} of branches) {
      pair(trunk,branch,true)
      pair(branch,trunk,true)
    }
  }
  return links
}
