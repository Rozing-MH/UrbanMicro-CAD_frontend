import { getGeometryWorker } from '@/workers'
import type {
  CrossSectionProfile,
  ElevationProfile,
  HalfEdge,
  Lane,
  LaneArrow,
  MeshData,
  Point2D,
  RoadSegment,
} from '@/types/road-network'
import { roadSections, type RoadPath } from '@/services/roadElevation'
import { triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { buildQuadraticCenterLine } from '@/adapters/BezierJsAdapter'

export function calculatePolylineLength(points: Point2D[]): number {
  let length = 0
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
  }
  return length
}

export async function buildSegmentGeometry(
  centerLine: Point2D[],
  profile: CrossSectionProfile,
  elevation: RoadPath['elevation'],
): Promise<MeshData> {
  // Pinia 的代理对象不能经 structured clone 发送给几何线程。
  const points = centerLine.map(({ x, y }) => ({ x, y }))
  const heights = { startZ: elevation.startZ, endZ: elevation.endZ }
  const halfWidth = profile.totalWidth / 2
  try {
    return await getGeometryWorker().buildRoadMesh(points, halfWidth, heights)
  } catch {
    return triangulateRibbon(roadSections(points, heights), halfWidth)
  }
}

export function offsetPolyline(points: Point2D[], offset: number): Point2D[] {
  if (points.length < 2) return points.map((point) => ({ ...point }))
  const first = points[0]
  const last = points[points.length - 1]
  const dx = last.x - first.x
  const dy = last.y - first.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  return points.map((point) => ({
    x: point.x + nx * offset,
    y: point.y + ny * offset,
  }))
}

export function createSegmentFromPoints(params: {
  id: string
  startNodeId: string
  endNodeId: string
  centerLine: Point2D[]
  profile: CrossSectionProfile
  elevation: ElevationProfile
  isCurved?: boolean
  controlPoint?: Point2D
  meshData?: MeshData
}): RoadSegment {
  return {
    id: params.id,
    startNodeId: params.startNodeId,
    endNodeId: params.endNodeId,
    centerLine: params.centerLine,
    profile: params.profile,
    elevation: params.elevation,
    isCurved: params.isCurved ?? false,
    controlPoint: params.controlPoint,
    length: calculatePolylineLength(params.centerLine),
    meshData: params.meshData,
  }
}

export function rebuildCurvedCenterLine(seg: RoadSegment, startPos: Point2D, endPos: Point2D): Point2D[] {
  if (!seg.controlPoint) return [startPos, endPos]
  return buildQuadraticCenterLine(startPos, seg.controlPoint, endPos, 32)
}

// ============================================================
// 从 roadNetworkStore 提取的纯函数
// ============================================================

/** 根据路段断面配置生成车道列表（纯函数版本） */
export function createLanesForSegment(seg: RoadSegment): Lane[] {
  return seg.profile.lanes.map((laneDef, index) => ({
    id: `${seg.id}:lane:${index}`,
    segmentId: seg.id,
    index,
    direction: laneDef.direction,
    type: laneDef.type,
    width: laneDef.width,
  }))
}

/** 根据路段生成正/反半边数组（纯函数版本，返回新半边而非直接写 Map） */
export function buildHalfEdgesForSegment(seg: RoadSegment): HalfEdge[] {
  const forwardId = `${seg.id}:he:forward`
  const backwardId = `${seg.id}:he:backward`
  return [
    {
      id: forwardId,
      originNodeId: seg.startNodeId,
      twinId: backwardId,
      nextId: '',
      segmentId: seg.id,
      laneIndex: 0,
    },
    {
      id: backwardId,
      originNodeId: seg.endNodeId,
      twinId: forwardId,
      nextId: '',
      segmentId: seg.id,
      laneIndex: 0,
    },
  ]
}

/** 生成车道箭头 Map 键（纯函数版本） */
export function laneArrowKey(arrow: Pick<LaneArrow, 'nodeId' | 'laneId'>): string {
  return `${arrow.nodeId}:${arrow.laneId}`
}

