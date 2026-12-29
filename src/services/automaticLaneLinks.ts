import type { Lane, RoadNode, RoadSegment } from '@/types/road-network'
import type { LaneConnector } from '@/types/traffic-rule'
import { isRampProfile, laneAnchors, laneLayout } from '@/utils/roadProfiles'
import { junctionLayout } from './junctionGeometry'
import type { Junction } from './laneMovements'

/** 只在方向明确的接缝和分合流口派生连接，保留手调的进口车道到目标路段的映射。 */
export function automaticLaneLinks(node: RoadNode, segments: Map<string,RoadSegment>, junction: Junction,
  outward: (s: RoadSegment, nodeId: string)=>number) {
  const links: LaneConnector[] = []
  if (node.controlMode==='TRAFFIC_LIGHT' || node.controlMode==='ROUNDABOUT') return links
  const arms: RoadSegment[] = []
  for (const id of node.connectedSegmentIds) {
    const s = segments.get(id)
    if (!s || s.centerLine.length<2 || !s.profile?.lanes?.length) return links
    const end = s.centerLine[s.startNodeId===node.id ? 0 : s.centerLine.length-1]
    if (Math.hypot(end.x-node.position.x,end.y-node.position.y)>1e-4) return links
    arms.push(s)
  }
  const ramps = arms.filter(s=>isRampProfile(s.profile))
  if (arms.length!==2 && !ramps.length) return links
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
  function pair(a: RoadSegment, b: RoadSegment, outside=false) {
    let from = ordered(a,true), to = ordered(b,false)
    if (!from.length || !to.length) return
    if (outside) {
      // 只取与匝道等宽的最外侧若干道，双道匝道允许与单道主路分合流。
      const width = isRampProfile(a.profile) ? from.length : to.length
      from = from.slice(-width)
      to = to.slice(-width)
    }
    for (let i=0; i<Math.max(from.length,to.length); i++) {
      const source = from[Math.min(i,from.length-1)], target = to[Math.min(i,to.length-1)]
      const row = junction.incoming.get(source.id)!
      if (row.movements.some(m=>junction.outgoing.get(m.link.toLaneId)?.segmentId===b.id)) continue
      links.push({
        id:'auto:'+JSON.stringify([node.id,source.id,target.id]),
        fromLaneId:source.id, toLaneId:target.id, fromAnchor:anchor(a,source), toAnchor:anchor(b,target),
      })
    }
  }

  if (arms.length===2) {
    const [a,b] = arms
    if (ramps.length!==2 && Math.cos(outward(a,node.id)-outward(b,node.id)) > -Math.SQRT1_2+1e-8) return links
    pair(a,b,ramps.length===1)
    pair(b,a,ramps.length===1)
  } else if (main.length===2) {
    const layout = junctionLayout(node,segments)
    if (!layout?.drawnRamp && !layout?.transition) return links
    pair(main[0],main[1])
    pair(main[1],main[0])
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
      pair(trunk,branch,true)
      pair(branch,trunk,true)
    }
  }
  return links
}
