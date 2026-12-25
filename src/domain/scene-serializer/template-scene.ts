import type { CrossSectionProfile, Point2D, RoadNode, RoadSegment, TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import { recalculateBoundary } from '@/services/topologyHealingService'
import { sectionWidth } from '@/utils/roadProfiles'
import { rebuildCurvedCenterLine } from '@/utils/roadGeometry'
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

// §7 种子将环形、半定向与直连匝道都写成三点直线。只识别原始占位坐标，
// 保留每条路的 ID、两端、车道和高程。已编辑的曲线及普通工程不进入此分支。
function expandSeedRamp(s: RoadSegment, category: string) {
  const loop = category === 'CLOVERLEAF' && /^s_loop_[ns][ew]$/.test(s.id)
  const semi = category === 'TURBINE' && /^s_semi_[ns][ew]$/.test(s.id)
  if ((!loop && !semi) || s.controlPoint || s.length != null || s.centerLine?.length !== 3) return
  const [a, m, b] = s.centerLine
  if (a.x !== 0 || b.y !== 0 || Math.abs(a.y) !== 100 || Math.abs(b.x) !== 100 ||
    m.x !== b.x / 2 || m.y !== a.y / 2) return
  s.isCurved = true
  if (semi) {
    s.controlPoint = { x: b.x * .9, y: a.y * .9 }
    s.centerLine = rebuildCurvedCenterLine(s, a, b)
    return
  }
  // 以象限内 (65,65) 为圆心取长弧，镜像到四个象限，与直连臂分开。
  const c = 65
  const radius = Math.hypot(c, 100 - c)
  const start = Math.atan2(100 - c, -c)
  const sweep = start - Math.atan2(-c, 100 - c)
  s.centerLine = Array.from({ length: 49 }, (_, i) => {
    if (i === 0) return a
    if (i === 48) return b
    const angle = start - sweep * i / 48
    return { x: Math.sign(b.x) * (c + radius * Math.cos(angle)), y: Math.sign(a.y) * (c + radius * Math.sin(angle)) }
  })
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

/** 仅在副本上迁移模板。普通工程、文件及历史快照仍走各自的严格入口。 */
export function readTemplateScene(data: unknown, name: string, category: string, serializer: SceneSerializer) {
  const snapshot = structuredClone(data) as TemplateData | undefined
  const topologyData = snapshot?.topologyData ?? snapshot?.topology
  const ruleData = snapshot?.ruleData ?? snapshot?.rules ?? { ruleSets: [] }
  if (!Array.isArray(topologyData?.nodes) || !Array.isArray(topologyData.segments)) {
    throw new Error('模板缺少拓扑数据')
  }
  const auto = new Set<string>()
  try {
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
        expandSeedRamp(s, category)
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
      s.isCurved ??= !!s.controlPoint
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
  return scene
}
