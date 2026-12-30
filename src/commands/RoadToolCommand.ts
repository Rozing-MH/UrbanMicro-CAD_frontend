import type { ICommand } from '@/types/commands'
import type { RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import { SLOPE_LIMITS } from '@/types/road-network'
import type { SegmentRules } from '@/types/traffic-rule'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { laneAnchors } from '@/utils/roadProfiles'
import { connectionPaths, outward, type ConnectionMode } from '@/services/roadConnections'
import { polylineLength } from '@/services/polylineGeometry'
import { rampElevationMode, slopePercent, slopeWarning } from '@/services/drawingInteractionService'
import { arrangeRoadNodes, type ArrangeMode } from './arrangeRoadNodes'
import { removeRoadNode } from './removeRoadNode'
import { createRoadRing } from './createRoadRing'
import { captureRoadNetwork, planDrawRoadTopology } from './roadDrawTopology'
import { migrateSplitRules } from './splitRoadRules'

export type RoadMode='remove'|ArrangeMode|ConnectionMode
export const roadModes:Record<RoadMode,string>={
  remove:'移除节点',line:'线性排列',circle:'环形排列',slope:'坡度调整',
  loop:'创建回路',connect:'创建连接',curve:'创建曲线',
}
export interface RoadPick {nodeId:string; segmentId?:string}
type Snapshot={network:RoadNetwork; rules:SegmentRules}
type Plan=Snapshot & {preview:RoadSegment[]; detail:string}

export function isConnection(mode:RoadMode):mode is ConnectionMode {
  return mode==='connect' || mode==='curve' || mode==='loop'
}

function connect({network:base,rules}:Snapshot,mode:ConnectionMode,nodes:RoadNode[],picks:RoadPick[],
  genId:()=>string,size?:number,roundabout=false):Plan {
  const [a,b]=nodes
  const [from,to]=picks.map(({nodeId,segmentId})=>{
    const s=base.segments.get(segmentId ?? '')
    if (!s || ![s.startNodeId,s.endNodeId].includes(nodeId)) throw new Error('请点击路段靠近所需端点的一侧')
    return s
  })
  if (from.id===to.id) throw new Error('请选择两条不同路段')
  const u=outward(from,a.id), back=outward(to,b.id)
  const v={x:-back.x,y:-back.y}
  const profile=from.profile
  const startZ=a.elevation,endZ=b.elevation
  const elevation={startZ,endZ,mode:rampElevationMode('GROUND',startZ,endZ)}
  // 新路沿选取顺序采样。反向单行路必须从可驶出的端点接入。
  const permits=(s:RoadSegment,forward:boolean)=>s.profile.lanes.some(l=>l.direction==='BOTH' ||
    l.direction===(forward?'FORWARD':'BACKWARD'))
  const forward=permits(from,a.id===from.endNodeId) && permits(to,b.id===to.startNodeId) && permits(from,true)
  const backward=permits(from,a.id===from.startNodeId) && permits(to,b.id===to.endNodeId) && permits(from,false)
  if (!forward && !backward) throw new Error('单行方向不通，请交换选取顺序或换一个路端')
  if (mode==='loop' && roundabout) {
    return {...createRoadRing(base,a,b,from,to,genId,size),rules}
  }
  const paths=connectionPaths(mode,a.position,u,b.position,v,profile.totalWidth/2,size)
  let reason='两端方向或间距不适合此线形，请调整参数或切换连接方式'
  for (const centerLine of paths) {
    const length=polylineLength(centerLine)
    const warning=slopeWarning(slopePercent(startZ,endZ,length),SLOPE_LIMITS[elevation.mode])
    if (warning) { reason=warning; continue }
    const segment:RoadSegment={id:genId(),profile,centerLine,length,elevation,
      startNodeId:a.id,endNodeId:b.id,isCurved:true}
    try {
      const result=planDrawRoadTopology(base,{segment,startNode:a,endNode:b,newStartNode:false,newEndNode:false},genId)
      const next=migrateSplitRules(base,result,rules)
      const extra=result.network.nodes.size-base.nodes.size
      return {network:result.network,rules:next,preview:[segment],
        detail:profile.name+' · '+length.toFixed(1)+' m'+(extra?' · 新增 '+extra+' 个交点':'')}
    } catch (error) {
      if (!(error instanceof Error)) throw error
      reason=error.message
    }
  }
  throw new Error(reason)
}

function updateAnchors(plan:Plan) {
  const {network,rules}=plan
  const changed=new Set(plan.preview.map(s=>s.id))
  function anchor(id:string) {
    const lane=network.lanes.get(id)
    if (lane && changed.has(lane.segmentId)) return laneAnchors(network.segments.get(lane.segmentId)!)[lane.index]
  }
  return {...plan,rules:{...rules,laneConnectors:rules.laneConnectors.map(link=>({
    ...link,fromAnchor:anchor(link.fromLaneId) ?? link.fromAnchor,toAnchor:anchor(link.toLaneId) ?? link.toAnchor,
  }))}}
}

function snapshot():Snapshot {
  return {network:captureRoadNetwork(useRoadNetworkStore()),rules:useTrafficRuleStore().captureSegmentRules()}
}

export class RoadToolCommand implements ICommand {
  readonly timestamp=Date.now()
  private before?:Snapshot
  private after?:Snapshot

  constructor(private mode:RoadMode,private picks:RoadPick[],private genId:()=>string,private size?:number,
    private roundabout=false) {}

  plan(state=snapshot()):Plan {
    const {mode,picks,size}=this
    if (size!==undefined && (!Number.isFinite(size) || size<=0)) throw new Error('请输入正数，留空自动计算')
    const nodes=picks.map(({nodeId})=>{
      const node=state.network.nodes.get(nodeId)
      if (!node) throw new Error('节点已变化，请重新选择')
      return node
    })
    if (new Set(nodes).size!==nodes.length) throw new Error('请勿重复选择同一节点')
    if (isConnection(mode)) {
      if (nodes.length!==2) throw new Error('请依次选择两个路端')
      return connect(state,mode,nodes,picks,this.genId,size,this.roundabout)
    }
    if (mode==='remove') {
      if (nodes.length!==1) throw new Error('请选择一个中间节点')
      return updateAnchors(removeRoadNode(state.network,state.rules,nodes[0],this.genId()))
    }
    if (nodes.length<3) throw new Error('请按顺序选择至少三个节点')
    return updateAnchors({...arrangeRoadNodes(state.network,mode,nodes,size),rules:state.rules})
  }

  execute() {
    const before=snapshot()
    this.after ??= this.plan(before)
    this.before=before
    this.apply(this.after)
  }

  private apply(state:Snapshot) {
    const road=useRoadNetworkStore()
    road.clearSelection()
    road.restoreNetwork(state.network)
    useTrafficRuleStore().restoreSegmentRules(state.rules)
  }

  undo() {
    if (this.before) this.apply(this.before)
    this.before=undefined
  }

  getDescription() { return roadModes[this.mode] }
}
