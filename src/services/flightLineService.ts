import type { TopologyData } from '@/types/road-network'
import type { FlightPlan, FlightPoint, FlightUpdate, SimVehicle, VehicleType } from '@/types/simulation'
import { laneLayout } from '@/utils/roadProfiles'
import { cutAt } from './roadElevation'
import { travelSections } from './junctionGeometry'
import type { buildRoutes, DirectedLane } from './simulationRoutes'

type Routes = ReturnType<typeof buildRoutes>

/** Worker 和导航预览共用同一个连接器分段，前后半段在节点处衔接。 */
export function guidance(routes: Routes, lane: DirectedLane, arc: number, entry?: string, next?: string) {
  let id: string | undefined, fraction = 0
  if (arc < lane.startCut && entry) {
    id = entry
    fraction = .5 + .5*arc/lane.startCut
  } else if (next && lane.endCut > 0 && arc >= lane.length-lane.endCut) {
    id = lane.exits.get(next)?.id
    fraction = .5*(1-(lane.length-arc)/lane.endCut)
  }
  const guide = id && routes.guides.get(id)
  if (id && guide) return { id, pose: guide.sample(fraction) }
}

export function flightSampler(topology: TopologyData, routes: Routes) {
  const roads = new Map(topology.segments.map(s => [s.id, {
    sections: travelSections(s,routes.cuts),
    offsets: laneLayout(s.profile).centers,
  }]))
  const pending = new Map<string, FlightUpdate['samples']>()
  const published = new Map<string, { lane: string; route: SimVehicle['plannedRoute']; index: number }>()

  function roadPoint(lane: DirectedLane, progress: number, lateral: number) {
    const physical = topology.lanes[lane.bufferIndex]
    const { sections, offsets } = roads.get(physical.segmentId)!
    const s = cutAt(sections, (lane.reverse ? 1-progress : progress)*sections[sections.length-1].arc)
    const d = (offsets[physical.index] ?? 0) + (lane.reverse ? -lateral : lateral)
    return { x: s.x + d*s.nx, y: s.y + d*s.ny, z: s.z }
  }

  function record(car: SimVehicle, pose?: FlightPoint, forFlight = true) {
    const lane = routes.lanes.get(car.currentLaneId)!
    const { x, y, z } = pose ?? roadPoint(lane,car.progress,car.lateralOffset)
    const sample = { x, y, z, segmentId: topology.lanes[lane.bufferIndex].segmentId }
    if (forFlight) {
      const samples = pending.get(car.id) ?? []
      samples.push(sample)
      pending.set(car.id, samples)
    }
    return sample
  }

  function plan(car: SimVehicle): FlightPlan {
    const segments: string[] = [], points: FlightPlan['points'] = []
    let entry = car.enteringConnector
    for (let i = car.currentRouteIndex; i < car.plannedRoute.length; i++) {
      const current = i === car.currentRouteIndex
      const id = current ? car.targetLaneId ?? car.currentLaneId : car.plannedRoute[i].laneId
      const lane = routes.lanes.get(id)!
      const next = car.plannedRoute[i+1]?.laneId
      const segment = topology.lanes[lane.bufferIndex].segmentId
      segments.push(segment)
      // 保留折线断面，切口内改采样连接器。相邻两段的公共端点只输出一次。
      const arcs = new Set<number>([lane.length])
      for (const s of roads.get(segment)!.sections) {
        const arc = lane.reverse ? lane.length-s.arc : s.arc
        if (arc > 0 && arc < lane.length && (!entry || arc > lane.startCut) &&
            (!next || arc < lane.length-lane.endCut)) arcs.add(arc)
      }
      for (let k = 1; k <= 8; k++) {
        if (entry && lane.startCut) arcs.add(lane.startCut*k/8)
        if (next && lane.endCut) arcs.add(lane.length-lane.endCut*k/8)
      }
      for (const arc of [...arcs].sort((a,b) => a-b)) {
        const t = arc/lane.length
        const { x, y, z } = guidance(routes,lane,arc,entry,next)?.pose ?? roadPoint(lane,t,0)
        points.push({ x, y, z, progress: i-car.currentRouteIndex+t })
      }
      entry = next && lane.exits.get(next)?.id
      if (!entry) break // 错过出口且尚无合法绕行，不画穿越路口的直线
    }
    return { segments, points }
  }

  function publish(car: SimVehicle): FlightUpdate {
    const previous = published.get(car.id)
    const lane = car.targetLaneId ?? car.currentLaneId
    const changed = previous?.lane !== lane || previous.route !== car.plannedRoute || previous.index !== car.currentRouteIndex
    const samples = pending.get(car.id) ?? []
    pending.delete(car.id)
    if (changed) published.set(car.id, { lane, route: car.plannedRoute, index: car.currentRouteIndex })
    return { id: car.id, type: car.type, progress: car.progress, samples, plan: changed ? plan(car) : undefined }
  }

  function remove(id: string) {
    pending.delete(id)
    published.delete(id)
  }

  return { record, publish, remove, reset() { pending.clear(); published.clear() } }
}

export interface FlightTrack {
  id: string
  type: VehicleType
  currentSegmentId: string
  visited: Set<string>
  history: FlightPoint[]
  progress: number
  plan: FlightPlan
}

/** 保留实际车头轨迹，不用后来的规划覆盖历史。整批在途 ID 也用于淘汰到达车辆。 */
export function mergeFlights(previous: Map<string, FlightTrack>, updates: FlightUpdate[]) {
  const tracks = new Map<string, FlightTrack>()
  for (const { id, type, progress, samples, plan } of updates) {
    const old = previous.get(id)
    const history = old?.history ?? []
    const visited = old?.visited ?? new Set<string>()
    for (const { x, y, z, segmentId } of samples) {
      visited.add(segmentId)
      const last = history[history.length-1]
      if (!last || x !== last.x || y !== last.y || z !== last.z) history.push({ x, y, z })
    }
    const route = plan ?? old?.plan
    // 同一发布批次可能跨段，也可能停车而未增加历史点。只取末步实际车道所在路段。
    const currentSegmentId = samples[samples.length-1]?.segmentId ?? old?.currentSegmentId
    if (route && currentSegmentId && history.length) {
      tracks.set(id, { id, type, currentSegmentId, progress, visited, history, plan: route })
    }
  }
  return tracks
}

export function countBySegment(tracks: Map<string, FlightTrack>) {
  const counts = new Map<string,number>()
  for (const {currentSegmentId} of tracks.values()) {
    counts.set(currentSegmentId, (counts.get(currentSegmentId) ?? 0) + 1)
  }
  return counts
}

export function filterFlights(tracks: Map<string, FlightTrack>, type: VehicleType | '', selected: Set<string>) {
  const selection = [...selected]
  return Array.from(tracks.values()).filter(track =>
    (!type || type === track.type) && (!selected.size ||
      track.plan.segments.some(id => selected.has(id)) || selection.some(id => track.visited.has(id))))
}
