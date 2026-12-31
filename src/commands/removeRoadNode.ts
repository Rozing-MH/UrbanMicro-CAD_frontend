import type { RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import type { LaneRestriction, SegmentRules } from '@/types/traffic-rule'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { defaultRestriction } from '@/services/laneRestrictions'
import { distance, polylineLength } from '@/services/polylineGeometry'
import { reshapeWarning } from '@/services/topologyHealingService'
import { paintRange } from '@/services/dividerRanges'
import { addSegment, captureRoadNetwork, finishTopology, removeSegment } from './roadDrawTopology'
import { migrateSplitRules } from './splitRoadRules'

function checkNode(node:RoadNode,base:RoadNetwork,rules:SegmentRules) {
  const store=useTrafficRuleStore()
  const id=node.id
  if (node.connectedSegmentIds.length!==2) throw new Error('只能移除恰好连接两段道路的节点')
  if (node.controlMode!=='NONE' || node.junctionLines?.length || node.hideStraightGuides ||
    node.tangentHandles?.length || store.legacyCrosswalks.has(id) ||
    [...store.crosswalks.values(),...rules.trafficLights,...rules.turnRestrictions,...base.laneArrows.values()]
      .some(item=>item.nodeId===id) ||
    useSimulationStore().odMatrix.pairs.some(p=>p.fromNodeId===id || p.toNodeId===id)) {
    throw new Error('此节点有手调、交规或 OD 引用，请先清理')
  }
  const local=(lane:string)=>node.connectedSegmentIds.includes(base.lanes.get(lane)?.segmentId ?? '')
  if (rules.laneConnectors.some(c=>local(c.fromLaneId) && local(c.toLaneId))) {
    throw new Error('请先取消此节点的手动车道连接')
  }
}

// 两段都朝向接点或都背向接点时，只翻转没有方向性依赖的对称双向路。
function reverseSymmetric(s:RoadSegment,base:RoadNetwork,rules:SegmentRules):RoadSegment {
  const {lanes,sidewalk}=s.profile
  const symmetric=sidewalk.leftWidth===sidewalk.rightWidth && lanes.every((l,i)=>{
    const opposite=lanes[lanes.length-1-i]
    return opposite.type===l.type && opposite.width===l.width &&
      opposite.direction===(l.direction==='BOTH'?'BOTH':l.direction==='FORWARD'?'BACKWARD':'FORWARD')
  })
  const onRoad=(id:string)=>base.lanes.get(id)?.segmentId===s.id
  if (!symmetric || [...base.laneArrows.values(),...rules.laneRestrictions].some(r=>onRoad(r.laneId)) ||
      rules.laneConnectors.some(c=>onRoad(c.fromLaneId) || onRoad(c.toLaneId)) ||
      rules.trafficLights.some(t=>t.steps.some(p=>p.greenLanes.some(onRoad)) || t.sensors?.some(p=>onRoad(p.laneId)))) {
    throw new Error('绘制方向相反，无法无损翻转单行路、非对称断面或带车道规则的道路')
  }
  return {...s,startNodeId:s.endNodeId,endNodeId:s.startNodeId,centerLine:[...s.centerLine].reverse(),
    elevation:{...s.elevation,startZ:s.elevation.endZ,endZ:s.elevation.startZ}}
}

function mergeRestrictions(base:RoadNetwork,rules:SegmentRules,a:RoadSegment,b:RoadSegment,merged:RoadSegment,speedLimit?:number) {
  const byId=new Map(rules.laneRestrictions.map(r=>[r.laneId,r]))
  const result=rules.laneRestrictions.filter(r=>![a.id,b.id].includes(base.lanes.get(r.laneId)?.segmentId ?? ''))
  const fraction=polylineLength(a.centerLine)/merged.length
  const signature=(r:LaneRestriction)=>JSON.stringify([r.speedLimit,[...r.allowedVehicleTypes].sort(),
    r.allowLeftChange,r.allowRightChange,r.isBusOnly,r.markingType])
  for (let i=0;i<a.profile.lanes.length;i++) {
    const left=a.id+':lane:'+i, right=b.id+':lane:'+i
    if (!byId.has(left) && !byId.has(right)) continue
    const x=byId.get(left) ?? defaultRestriction(base.lanes.get(left)!,a.profile,speedLimit)
    const y=byId.get(right) ?? defaultRestriction(base.lanes.get(right)!,b.profile,speedLimit)
    if (signature(x)!==signature(y)) throw new Error('两段车道规则不同，请先统一限速、准入和标线')
    const rule={...x,laneId:merged.id+':lane:'+i}
    delete rule.markingRanges
    for (const [r,start,end] of [[x,0,fraction],[y,fraction,1]] as const) {
      const at=(t:number)=>t===1?end:start+(end-start)*t
      for (const range of r.markingRanges ?? []) {
        rule.markingRanges=paintRange(rule.markingRanges ?? [],at(range.start),at(range.end),range.type)
      }
    }
    result.push(rule)
  }
  return result
}

export function removeRoadNode(base:RoadNetwork,rules:SegmentRules,node:RoadNode,id:string,speedLimit?:number) {
  checkNode(node,base,rules)
  let [a,b]=node.connectedSegmentIds.map(key=>base.segments.get(key)!)
  if (a.startNodeId===node.id) [a,b]=[b,a]
  if (a.endNodeId!==node.id) a=reverseSymmetric(a,base,rules)
  if (b.startNodeId!==node.id) b=reverseSymmetric(b,base,rules)
  if (a.startNodeId===b.endNodeId || a.elevation.mode!==b.elevation.mode ||
    JSON.stringify(a.profile)!==JSON.stringify(b.profile)) throw new Error('请选用相同断面和高程模式的两段连续道路')
  const centerLine=[...a.centerLine,...b.centerLine.slice(1)]
  if (centerLine.length===3 && Math.abs(polylineLength(centerLine)-distance(centerLine[0],centerLine[2]))<1e-8) {
    centerLine.splice(1,1)
  }
  const merged:RoadSegment={...a,id,endNodeId:b.endNodeId,centerLine,length:polylineLength(centerLine),
    controlPoint:undefined,isCurved:false,meshData:undefined,elevation:{...a.elevation,endZ:b.elevation.endZ}}
  const network=captureRoadNetwork(base)
  removeSegment(network,a.id)
  removeSegment(network,b.id)
  network.nodes.delete(node.id)
  addSegment(network,merged)
  const warning=reshapeWarning(merged,centerLine,network.segments)
  if (warning) throw new Error(warning)
  const splitHosts=new Map([[a.id,[merged]],[b.id,[merged]]])
  finishTopology(base,network,new Set([a.startNodeId,b.endNodeId]),splitHosts,[])
  // 原两段的外端节点各自只对应新路的一端，复用切分时的引用迁移。
  const next=migrateSplitRules(base,{network,splitHosts},{...rules,laneRestrictions:[]})
  next.laneRestrictions=mergeRestrictions(base,rules,a,b,merged,speedLimit)
  return {network,rules:next,preview:[merged],detail:'合并为 '+merged.length.toFixed(1)+' m · 两端高程线性过渡'}
}
