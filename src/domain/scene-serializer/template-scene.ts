import type { CrossSectionProfile, Point2D, RoadNode, RoadSegment, TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import { recalculateBoundary } from '@/services/topologyHealingService'
import { laneAnchors, laneLayout, mainRoadProfile, sectionWidth, type MainLaneCount } from '@/utils/roadProfiles'
import { buildLaneMovements, turnAt } from '@/services/laneMovements'
import type { SceneRebuildResult } from './types'
import { shapeInterchange } from './interchange'
import { viaductData } from './viaduct'
import type { SceneSerializer } from './scene-serializer'
import { readProjectData } from './project-file'

type OldWalk = { width: number; hasCurb?: boolean }
type OldProfile = CrossSectionProfile & { sidewalkLeft?: OldWalk; sidewalkRight?: OldWalk }
type OldNode = RoadNode & { boundary?: Point2D[] }
type TemplateData = {
  topologyData?: TopologyData
  topology?: TopologyData
  ruleData?: RuleData
  rules?: RuleData
}

function migrateProfile(profile: OldProfile, id: string, name: string) {
  const { sidewalkLeft, sidewalkRight, ...p } = profile
  if (!p.sidewalk && sidewalkLeft && sidewalkRight) {
    p.sidewalk = {
      leftWidth: sidewalkLeft.width, rightWidth: sidewalkRight.width,
      hasCurb: sidewalkLeft.hasCurb !== false || sidewalkRight.hasCurb !== false,
    }
  }
  p.id ??= id
  p.name ??= name
  p.lanes = p.lanes.map((lane, i) => ({ ...lane, id: lane.id ?? 'l' + (i + 1) }))
  const ids = new Set(p.lanes.map(l => l.id))
  if (ids.size !== p.lanes.length || p.lanes.some(l => typeof l.id !== 'string' || !l.id.trim())) {
    throw new Error('断面车道标识无效或重复')
  }
  p.totalWidth ??= sectionWidth(p)
  return p
}

/** 旧库把两个非对称断面作为带同一断面的双臂场景发布。普通用户工程不抽取首段。 */
export function sectionFromTemplate(data: unknown, id: string, name: string) {
  const snapshot = data as TemplateData | undefined
  const topology = snapshot?.topologyData ?? snapshot?.topology
  const segments = topology?.segments
  if (!Array.isArray(segments) || segments.length !== 2 ||
    !segments.every(s => /^n_ext_[ns]$/.test(s?.endNodeId) && (s.profile as OldProfile)?.sidewalkLeft)) return null
  return migrateProfile(segments[0].profile, 'template-' + id, name)
}

// 旧种子的路口与端点是以节点为中心的固定矩形。保留手调顶点、切线和新版 polygonVertices。
function isSeedBoundary(n: RoadNode) {
  if (n.tangentHandles?.length || n.polygonVertices.length !== 4) return false
  const [first] = n.polygonVertices
  const dx = n.position.x - first.x
  const dy = n.position.y - first.y
  if (!((dx === dy && [12, 15, 20].includes(dx)) || (dx === 20 && dy === 15))) return false
  return n.polygonVertices.every((p, i) =>
    p.x === n.position.x + (i === 1 || i === 2 ? dx : -dx) &&
    p.y === n.position.y + (i < 2 ? -dy : dy))
}

// 仅修正旧库空白交规的占位样例，不能按车道数推断用户道路的方向。
function isTrafficSeed(topology: TopologyData, rules: Pick<RuleData,'ruleSets'>, category: string) {
  const {segments, nodes} = topology
  const cross = category === 'BASIC_INTERSECTION' && nodes.length === 1 && segments.length === 4 &&
    segments.every(s => s.startNodeId === 'n1' && /^n_ext_[nsew]$/.test(s.endNodeId))
  const interchange = ['DIAMOND','TURBINE','CLOVERLEAF'].includes(category) &&
    nodes.length === 8 && segments.length === (category === 'CLOVERLEAF' ? 14 : 10) &&
    segments.some(s => s.id === 's_rn_rs') && segments.some(s => /^s_(loop|ramp|semi)_/.test(s.id))
  return (cross || interchange) && !topology.lanes?.length && !topology.laneArrows?.length && rules.ruleSets?.length &&
    segments.every(s => (s.profile as OldProfile)?.sidewalkLeft && !s.length &&
      s.profile.lanes.every(l => l.type === 'CAR' && l.direction === 'FORWARD')) &&
    rules.ruleSets?.every(r => !r.laneConnectors?.length && !r.turnRestrictions?.length &&
      !r.laneRestrictions?.length && !r.laneArrows?.length &&
      (!r.trafficLight || (r.trafficLight.steps.length === 1 && !r.trafficLight.steps[0].greenLanes.length)))
}

// 中式高架沿行驶方向由内向外编号，从 0 起。下桥车在地面外侧道分流到第三至第五道。
function approachLink(a: RoadSegment,b: RoadSegment,x: number,y: number,turn: ReturnType<typeof turnAt>) {
  if (a.profile.id==='viaduct-approach') {
    if (b.profile.id==='viaduct-service') return x===y
    if (turn==='LEFT') return x===2 && y===0
    if (turn==='RIGHT') return x===4 && y===1
    return [0,1,-1,2,-1][x]===y
  }
  if (b.profile.id==='viaduct-approach') {
    if (a.profile.id==='viaduct-service') return x===Math.min(y,2)
    // 横路左转既可进入内侧道，也可选通往上匝道的外侧道。
    if (turn==='LEFT') return x===0 && (y===0 || y===2)
    return turn==='RIGHT' && x===1 && y===2
  }
}

function connectTrafficSeed({network, ruleSets}: SceneRebuildResult) {
  const {junctions} = buildLaneMovements(network, new Map(), new Map())
  const anchors = new Map(Array.from(network.segments, ([id,s]) => [id, laneAnchors(s)]))
  // 按距中央分隔带的顺序配对，反向车道编号与正向相反。
  const ranks = new Map(Array.from(network.segments, ([id,s]) => {
    const {centers} = laneLayout(s.profile)
    return [id,centers.map(v=>centers.filter(w=>w*v>0 && Math.abs(w)<Math.abs(v)).length)]
  }))
  for (const set of ruleSets) {
    const junction = junctions.get(set.nodeId)
    if (!junction) continue
    const incoming: string[] = []
    const left = new Set<string>(), through = new Set<string>()
    for (const {lane: from} of junction.incoming.values()) {
      for (const to of junction.outgoing.values()) {
        if (from.segmentId === to.segmentId) continue
        const a = network.segments.get(from.segmentId)!, b = network.segments.get(to.segmentId)!
        // 只连接主线与主线、主线与匝道。禁止在同一口直接从匝道掉进另一条匝道。
        if (a.profile.lanes.length === 1 && b.profile.lanes.length === 1 &&
          network.nodes.get(set.nodeId)!.connectedSegmentIds.length !== 2) continue
        // 分流只从同向主线驶出，汇流只进同向主线。菱形地面信控口允许转向。
        const turn = turnAt(set.nodeId,a,b)
        if (!set.trafficLight && turn !== 'STRAIGHT') continue
        const x = ranks.get(a.id)![from.index], y = ranks.get(b.id)![to.index]
        const outside = (s:RoadSegment) => Math.max(0,s.profile.lanes.length/2-1)
        const connects = approachLink(a,b,x,y,turn) ?? (
          turn==='STRAIGHT' && a.profile.lanes.length>1 && b.profile.lanes.length>1 ? x===y :
          turn==='LEFT' ? x===0 && y===0 : x===outside(a) && y===outside(b))
        if (!connects) continue
        if (turn==='LEFT') left.add(from.id)
        else through.add(from.id)
        set.laneConnectors.push({
          id: 'link-' + from.id + '-' + to.id, fromLaneId: from.id, toLaneId: to.id,
          fromAnchor: anchors.get(a.id)![from.index], toAnchor: anchors.get(b.id)![to.index],
        })
      }
      incoming.push(from.id)
    }
    const light = set.trafficLight
    if (light) {
      const step = light.steps[0]
      if (set.nodeId === 'n1' && incoming.length >= 4) {
        const vertical = (id: string) => {
          const lane = network.lanes.get(id)!
          return /^n_ext_[ns]$/.test(network.segments.get(lane.segmentId)!.endNodeId)
        }
        const axes = [incoming.filter(vertical),incoming.filter(id=>!vertical(id))]
        light.steps = axes.flatMap((greenLanes,i) => (['THROUGH','LEFT'] as const).map(movement => ({
          ...step, id: light.id + ':step:' + i + ':' + movement, movement,
          greenLanes:greenLanes.filter(id=>(movement==='LEFT'?left:through).has(id)),
          minGreenTime: movement === 'LEFT' ? 9 : 15, maxGreenTime: movement === 'LEFT' ? 9 : 15,
        })))
      } else {
        const groups = new Map<string,string[]>()
        for (const id of incoming) {
          const segment = network.lanes.get(id)!.segmentId
          groups.set(segment,[...(groups.get(segment) ?? []),id])
        }
        light.steps = Array.from(groups.values(),(greenLanes,i) => ({
          ...step, id: light.id + ':step:' + i, greenLanes, minGreenTime: 12, maxGreenTime: 12,
        }))
      }
    }
  }
}

export function createViaductScene(serializer: SceneSerializer, count: MainLaneCount) {
  const {scene} = readProjectData(viaductData(count),serializer)
  const {nodes,segments} = scene.network
  for (const n of nodes.values()) n.polygonVertices = recalculateBoundary(n.id,nodes,segments)
  connectTrafficSeed(scene)
  return scene
}

/** 仅在副本上迁移模板。普通工程、文件及历史快照仍走各自的严格入口。 */
export function readTemplateScene(data: unknown, name: string, category: string, serializer: SceneSerializer, count: MainLaneCount = 2) {
  const snapshot = structuredClone(data) as TemplateData | undefined
  const topologyData = snapshot?.topologyData ?? snapshot?.topology
  const ruleData = snapshot?.ruleData ?? snapshot?.rules ?? { ruleSets: [] }
  if (!Array.isArray(topologyData?.nodes) || !Array.isArray(topologyData.segments)) {
    throw new Error('模板缺少拓扑数据')
  }
  const auto = new Set<string>()
  let trafficSeed = false
  try {
    trafficSeed = !!isTrafficSeed(topologyData, ruleData, category)
    if (count>2 && !trafficSeed) throw new Error('仅支持内置标准十字与立交样例扩宽')
    const nodes = new Map(topologyData.nodes.map(n => [n.id, n]))
    for (const n of topologyData.nodes as OldNode[]) {
      if (!n.polygonVertices && Array.isArray(n.boundary)) {
        n.polygonVertices = n.boundary
        delete n.boundary
        if (isSeedBoundary(n)) auto.add(n.id)
      }
    }
    for (const s of topologyData.segments) {
      if (!s.profile) throw new Error('缺少道路断面')
      if ((s.profile as OldProfile).sidewalkLeft) {
        if (!nodes.has(s.endNodeId) && /^n_ext_[nsew]$/.test(s.endNodeId) && nodes.has(s.startNodeId)) {
          const endpoint: RoadNode = {
            id: s.endNodeId, position: { ...s.centerLine.at(-1)! }, elevation: s.elevation.endZ,
            controlMode: 'NONE', connectedSegmentIds: [s.id], polygonVertices: [],
          }
          topologyData.nodes.push(endpoint)
          nodes.set(endpoint.id, endpoint)
        }
      }
      s.profile = migrateProfile(s.profile, 'profile-' + s.id, name)
      if (trafficSeed) {
        const lanes = s.profile.lanes
        if (lanes.length === 2) {
          if (count>2) s.profile = mainRoadProfile(count)
          else lanes[1].direction = 'BACKWARD'
        }
      }
      s.isCurved ??= !!s.controlPoint
    }
    if (trafficSeed && category !== 'BASIC_INTERSECTION' && topologyData.nodes.every(n=>auto.has(n.id))) {
      shapeInterchange(topologyData,ruleData,category)
      for (const n of topologyData.nodes) {
        nodes.set(n.id,n)
        auto.add(n.id)
      }
    }
    const seen = new Set<string>()
    for (const set of ruleData.ruleSets ?? []) {
      const node = nodes.get(set.nodeId)
      if (!node || seen.has(set.nodeId)) throw new Error('规则节点无效或重复')
      seen.add(set.nodeId)
      if (auto.has(node.id) && node.controlMode === 'NONE' && set.nodeControlMode === 'YIELD') {
        node.controlMode = 'YIELD'
      }
      const light = set.trafficLight
      if (!light) continue
      light.nodeId ??= node.id
      if (light.nodeId !== node.id) throw new Error('信控节点不匹配')
      light.currentStepIndex ??= 0
      light.timeInCurrentStep ??= 0
      light.steps.forEach((step, i) => { step.id ??= light.id + ':step:' + i })
    }
  } catch (err) {
    throw new Error('无效的模板：' + (err instanceof Error && !(err instanceof TypeError) ? err.message : '数据结构错误'))
  }
  const { scene } = readProjectData({ topologyData, ruleData }, serializer)
  const { nodes, segments } = scene.network
  for (const id of auto) nodes.get(id)!.polygonVertices = recalculateBoundary(id, nodes, segments)
  if (trafficSeed) connectTrafficSeed(scene)
  return scene
}
