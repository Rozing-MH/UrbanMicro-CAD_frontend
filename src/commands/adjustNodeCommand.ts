import { roadEditing } from '@/services/roadEditing'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { laneAnchors } from '@/utils/roadProfiles'
import type { LaneConnector } from '@/types/traffic-rule'
import type { ICommand } from '@/types/commands'
import type { Point2D, Point3D, RoadNode, RoadSegment } from '@/types/road-network'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { checkRampFit, junctionHandles, junctionLayout, junctionSurface, matchesLayout, rebaseJunction } from '@/services/junctionGeometry'
import { recalculateBoundary, reshapeWarning } from '@/services/topologyHealingService'
import { distance, polylineLength } from '@/services/polylineGeometry'
import { rebuildCurvedCenterLine } from '@/utils/roadGeometry'

export interface NodeChanges {
  nodes: Map<string, RoadNode>
  segments: Map<string, RoadSegment>
}

type Adjustment =
  | { kind: 'move'; from: Point3D; to: Point3D }
  | { kind: 'transform'; radians: number; sx: number; sy: number }
  | { kind: 'vertex'; index: number; point: Point2D }
  | { kind: 'tangent'; index: number; direction: Point3D; length: number }
  | { kind: 'radius'; radius: number }
  | { kind: 'reset' }

// 曲线拆段后只有折线采样。沿原里程平滑分配接点位移，两端权重的导数为零。
function moveSamples(line: Point2D[], start: Point2D, end: Point2D, followJoint: boolean): Point2D[] {
  if (!followJoint || line.length <= 2) return [start, ...line.slice(1, -1), end]
  const length = polylineLength(line)
  const first = line[0], last = line.at(-1)!
  let arc = 0
  return line.map((p, i) => {
    if (i === 0) return start
    if (i === line.length - 1) return end
    arc += distance(line[i - 1], p)
    const t = arc / (length || 1)
    const w = t * t * (3 - 2 * t)
    return {
      x: p.x + (start.x - first.x) * (1 - w) + (end.x - last.x) * w,
      y: p.y + (start.y - first.y) * (1 - w) + (end.y - last.y) * w,
    }
  })
}

export function reshapeSegment(seg: RoadSegment, a: RoadNode, b: RoadNode, followJoint = false): RoadSegment {
  const centerLine = seg.isCurved && seg.controlPoint
    ? rebuildCurvedCenterLine(seg, a.position, b.position)
    : moveSamples(seg.centerLine, a.position, b.position, followJoint)
  return { ...seg, startNodeId: a.id, endNodeId: b.id, centerLine, length: polylineLength(centerLine),
    meshData: undefined, elevation: { ...seg.elevation, startZ: a.elevation, endZ: b.elevation } }
}

export function movedConnectors(segments: Map<string, RoadSegment>) {
  const store = useRoadNetworkStore()
  const links: LaneConnector[] = []
  if (!segments.size) return links
  const anchor = (id: string) => {
    const lane = store.lanes.get(id)
    const segment = lane && segments.get(lane.segmentId)
    return lane && segment ? laneAnchors(segment)[lane.index] : undefined
  }
  for (const link of useTrafficRuleStore().laneConnectors.values()) {
    const from = anchor(link.fromLaneId), to = anchor(link.toLaneId)
    if (!from && !to) continue
    links.push({ ...link, fromAnchor: from ?? link.fromAnchor, toAnchor: to ?? link.toAnchor })
  }
  return links
}

function planMove(node: RoadNode, from: Point3D, to: Point3D, settings: typeof roadEditing): NodeChanges {
  const store = useRoadNetworkStore()
  const { x, y, z } = to
  if (![x,y,z].every(Number.isFinite) || node.position.x !== from.x || node.position.y !== from.y || node.elevation !== from.z) {
    throw new Error('节点坐标无效或已改变，请重新选择')
  }
  const nodes = new Map(store.nodes), segments = new Map(store.segments)
  nodes.set(node.id, { ...node, position: { x, y }, elevation: z })
  const affected = new Set([node.id])
  const changes: NodeChanges = { nodes: new Map(), segments: new Map() }
  for (const id of node.connectedSegmentIds) {
    const seg = segments.get(id)
    if (!seg || (seg.startNodeId !== node.id && seg.endNodeId !== node.id)) throw new Error('节点连接不完整')
    const a = nodes.get(seg.startNodeId), b = nodes.get(seg.endNodeId)
    if (!a || !b) throw new Error('路段缺少端点')
    const next = reshapeSegment(seg, a, b, node.connectedSegmentIds.length > 1)
    segments.set(id, next)
    changes.segments.set(id, next)
    affected.add(a.id)
    affected.add(b.id)
  }
  for (const seg of changes.segments.values()) {
    const warning = reshapeWarning(seg, seg.centerLine, segments, store.getSegment(seg.id), settings)
    if (warning) throw new Error(warning)
  }
  for (const id of affected) {
    const original = store.getNode(id)!
    const candidate = { ...nodes.get(id)!, polygonVertices: recalculateBoundary(id, nodes, segments) }
    checkRampFit(candidate,segments,undefined,nodes)
    if (junctionLayout(original, store.segments) && !junctionLayout(candidate, segments)) {
      throw new Error('路口切口相交，请增大夹角或延长路段')
    }
    changes.nodes.set(id, rebaseJunction(original, candidate, store.segments, segments))
  }
  return changes
}

/** 拖动只绘制 plan 的结果。松开时重新校验并一次性写入受影响的节点、路段。 */
export class AdjustNodeCommand implements ICommand {
  private readonly settings = roadEditing
  readonly timestamp = Date.now()
  private before?: NodeChanges
  private previousLinks: LaneConnector[] = []

  constructor(readonly nodeId: string, private edit: Adjustment) {}

  plan(): NodeChanges {
    const store = useRoadNetworkStore()
    const source = store.getNode(this.nodeId)
    if (!source) throw new Error('目标节点不存在')
    const edit = this.edit
    if (edit.kind === 'move') return planMove(source, edit.from, edit.to, this.settings)
    const layout = junctionLayout(source, store.segments)
    if (!layout) throw new Error('相邻道路没有足够的路口调整空间')
    const node = { ...(layout.adaptedNode ?? source) }
    if (!matchesLayout(node, layout) || edit.kind === 'reset') {
      node.polygonVertices = layout.vertices
      delete node.tangentHandles
    }
    const vertices = node.polygonVertices.slice()
    const handles = junctionHandles(node)
    if ('index' in edit && (edit.index%3 !== 2 || !vertices[edit.index])) throw new Error('只能调整路臂之间的拐点')
    switch (edit.kind) {
      case 'vertex':
        vertices[edit.index] = { ...edit.point }
        break
      case 'tangent': {
        const { direction, length, index } = edit
        const norm = Math.hypot(direction.x, direction.y, direction.z)
        if (!(norm > 0 && Number.isFinite(norm) && length > 0 && length <= 50)) throw new Error('切线长度须在 0 至 50 米内')
        handles[index] = { index, elevation: node.elevation, length,
          direction: { x: direction.x/norm, y: direction.y/norm, z: direction.z/norm } }
        break
      }
      case 'radius': {
        if (!(edit.radius >= 0 && edit.radius <= 50)) throw new Error('圆角半径须在 0 至 50 米内')
        const defaults = junctionHandles({ ...node, tangentHandles: undefined })
        for (let i = 2; i < handles.length; i += 3) handles[i] = { ...defaults[i], length: edit.radius }
        break
      }
      case 'transform': {
        const { sx, sy, radians } = edit
        if (!(sx > 0 && sy > 0)) throw new Error('缩放比例必须为正')
        const c = Math.cos(radians), s = Math.sin(radians)
        const project = (x: number, y: number) => ({ x: x*sx*c - y*sy*s, y: x*sx*s + y*sy*c })
        for (let i = 2; i < vertices.length; i += 3) {
          const { x, y } = node.position
          const p = project(vertices[i].x-x, vertices[i].y-y)
          vertices[i] = { x: p.x+x, y: p.y+y }
          const h = handles[i], d = project(h.direction.x, h.direction.z)
          const norm = Math.hypot(d.x, d.y, h.direction.y)
          handles[i] = { ...h, length: sx === 1 && sy === 1 ? h.length : h.length*norm,
            direction: { x: d.x/norm, y: h.direction.y/norm, z: d.y/norm } }
        }
        break
      }
    }
    node.polygonVertices = vertices
    if (handles.some(h => h.length)) node.tangentHandles = handles
    else delete node.tangentHandles
    if (handles.some(h => !Number.isFinite(h.length) || h.length > 50)) throw new Error('切线长度不能超过 50 米')
    if (!junctionSurface(node, layout)) throw new Error('路口边界会自交或翻面，请减小调整幅度')
    return { nodes: new Map([[node.id, node]]), segments: new Map() }
  }

  execute(): void {
    const store = useRoadNetworkStore()
    const changes = this.plan()
    const rules = useTrafficRuleStore()
    const links = movedConnectors(changes.segments)
    this.previousLinks = links.map(link => rules.laneConnectors.get(link.id)!)
    this.before = {
      nodes: new Map([...changes.nodes.keys()].map(id => [id, store.getNode(id)!])),
      segments: new Map([...changes.segments.keys()].map(id => [id, store.getSegment(id)!])),
    }
    store.applyNodeChanges(changes)
    for (const link of links) rules.addLaneConnector(link)
  }

  undo(): void {
    if (this.before) useRoadNetworkStore().applyNodeChanges(this.before)
    for (const link of this.previousLinks) useTrafficRuleStore().addLaneConnector(link)
    this.previousLinks = []
    this.before = undefined
  }

  getDescription(): string { return `Adjust node ${this.nodeId} (${this.edit.kind})` }
}

export class MoveNodeCommand extends AdjustNodeCommand {
  constructor(id: string, from: Point3D, to: Point3D) {
    super(id, { kind: 'move', from, to })
  }
}
