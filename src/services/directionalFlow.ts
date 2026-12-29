import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import { DEFAULT_FLOW_PER_HOUR, type ODPair, type VehicleMixConfig } from '@/types/simulation'
import { buildRoutes } from './simulationRoutes'

export interface FlowEntry {
  id: string
  exits: string[]
}

// 地图坐标 +Y 向南。按方位再按坐标排序，同一侧多个出入口用稳定序号区分。
export function flowDirections(topology: TopologyData, rules: RuleData, mix: VehicleMixConfig) {
  const ends = topology.nodes.filter(n => n.connectedSegmentIds.length === 1)
  const labels = new Map<string,string>()
  const entries: FlowEntry[] = []
  if (ends.length < 2) return {entries,labels,hasCycleways:false}
  const center = ends.reduce((c,n) => ({x:c.x+n.position.x/ends.length,y:c.y+n.position.y/ends.length}),{x:0,y:0})
  const sides = ['北','东北','东','东南','南','西南','西','西北']
  const bySide = sides.map(()=>[] as string[])
  ends.sort((a,b)=>a.position.x-b.position.x || a.position.y-b.position.y || a.id.localeCompare(b.id))
  for (const {position:p,id} of ends) {
    const angle = Math.atan2(p.x-center.x,center.y-p.y)
    bySide[(Math.round(angle*4/Math.PI)+8)%8].push(id)
  }
  bySide.forEach((ids,k)=>ids.forEach((id,i)=>labels.set(id,sides[k]+(ids.length>1 ? i+1 : ''))))
  // 独立骑行道与机动车道往往紧邻，地图和流量输入框同时区分两类路端。
  const cycleways=new Set(topology.segments.filter(s=>s.profile.lanes.length &&
    s.profile.lanes.every(l=>l.type==='BIKE')).map(s=>s.id))
  const bikeEnds=ends.filter(end=>cycleways.has(end.connectedSegmentIds[0]))
  for (const end of bikeEnds) {
    labels.set(end.id,'骑行'+labels.get(end.id))
  }
  const graph = buildRoutes(topology,rules)
  // 每个车型独立遍历，不能把半程公交专用与半程禁公交拼成一条可行路线。
  for (const id of labels.keys()) {
    const reachable = new Set<string>()
    for (const {type,ratio} of mix.ratios) {
      if (ratio <= 0) continue
      const queue = new Set((graph.starts.get(id) ?? []).map(l=>l.id))
      for (const key of queue) {
        if (!graph.allows(key,type)) continue
        const lane = graph.lanes.get(key)!
        if (lane.endNodeId !== id) reachable.add(lane.endNodeId)
        for (const target of lane.exits.keys()) queue.add(target)
      }
    }
    const exits = [...labels.keys()].filter(end=>reachable.has(end))
    if (exits.length) entries.push({id,exits})
  }
  return {entries,labels,hasCycleways:bikeEnds.length>0}
}

export function distribute(total: number, weights: number[]) {
  const sum = weights.reduce((n,v)=>n+v,0)
  let previous = 0, cumulative = 0
  return weights.map((w,i)=>{
    cumulative += sum ? w/sum : 1/weights.length
    const next = i===weights.length-1 ? total : Math.round(total*cumulative)
    const amount = next-previous
    previous = next
    return amount
  })
}

export function initialFlows(entries: FlowEntry[], total = DEFAULT_FLOW_PER_HOUR): ODPair[] {
  return entries.flatMap(({id,exits}) => {
    const volumes = distribute(total,exits.map(()=>1))
    return exits.map((toNodeId,i)=>({fromNodeId:id,toNodeId,volumePerHour:volumes[i]}))
  })
}

// 仅合并正在调整的起终点，保留其他手填 OD（包括内部节点）。
export function changeFlows(pairs: ODPair[], from: string, volumes: Map<string,number>) {
  return [...pairs.filter(p=>p.fromNodeId!==from || !volumes.has(p.toNodeId)),
    ...Array.from(volumes,([toNodeId,volumePerHour])=>({fromNodeId:from,toNodeId,volumePerHour}))]
}
