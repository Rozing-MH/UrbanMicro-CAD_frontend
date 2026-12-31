import {
  emptyWindow, HOURLY_FACTOR, METRIC_WINDOW_SECONDS, VEHICLE_SPECS,
  type IDMParams, type LaneMetricSnapshot, type SignalApproach, type SimVehicle, type VehicleType,
} from '@/types/simulation'
import type { DirectedLane } from './simulationRoutes'
import { idm, type TrafficStep } from './simulationMotion'

// 演示用当量与饱和流率，未经当地标定。原始辆数和评级分母始终按实际车次。
const PCU: Record<VehicleType, number> = { CAR: 1, BUS: 2, TRUCK: 2, BIKE: .5, TRAM: 3 }
const CAPACITY = 1800

function counters(length: number) {
  return {
    length, seconds: 0, distance: 0, freeSeconds: 0, exits: 0, pcu: 0, vehicles: 0, queue: 0, peak: 0,
    approaches: new Map<string, SignalApproach>(),
  }
}

type Reference = { speed: number; lead: number; elapsed: number; freeTime: number | null }

// 按车、按子步取仿真实际采用的目标速度。跨入低限速车道的短暂超速不能抵消排队损失。
function recordTravel(row: ReturnType<typeof counters>, seconds: number, meters: number, limit: number) {
  row.seconds += seconds
  row.distance += meters
  row.freeSeconds += Math.min(seconds, meters / limit)
}

/** 同车、同入口速度、不受阻的 IDM 参考车。按实际弧长比较两车抵达进口末端的时间。 */
function travelLoss(ref: Reference, car: SimVehicle, params: IDMParams, limit: number,
  nextLimit: number, remaining: number, distance: number, dt: number, elapsed: number) {
  if (ref.freeTime === null) {
    const left = Math.max(0, remaining - ref.lead)
    const b = Math.min(params.comfortableDeceleration, VEHICLE_SPECS[car.type].comfortableDeceleration)
    const speed = Math.min(limit, Math.sqrt(nextLimit ** 2 + 2*b*left),
      ref.speed + Math.max(-2*b, idm(ref.speed, limit, car.type, params))*dt)
    const travel = (ref.speed + speed)*dt/2
    if (travel >= left) ref.freeTime = ref.elapsed + (travel ? dt*left/travel : 0)
    ref.speed = speed
    ref.lead += travel - distance
  }
  ref.elapsed += elapsed
  return ref.freeTime === null ? 0 : Math.max(0, ref.elapsed - ref.freeTime)
}

/** 统计与发布解耦。一个批次可以越过窗末，已发布的数字不能随下一步变化。 */
export class SimulationMetrics {
  stats = emptyWindow()
  private lanes = new Map<string, ReturnType<typeof counters>>()
  private references = new Map<string, Reference>()
  private arrivals = 0

  constructor(private directed: Map<string, DirectedLane>, private signals: ReadonlySet<string>,
    private params: IDMParams) {
    for (const lane of directed.values()) {
      if (!this.lanes.has(lane.physicalId)) this.lanes.set(lane.physicalId, counters(lane.length))
    }
  }

  reset() {
    this.stats = emptyWindow()
    this.references.clear()
    this.clearCounters()
  }

  private clearCounters() {
    this.arrivals = 0
    for (const [id, row] of this.lanes) this.lanes.set(id, counters(row.length))
  }

  private approach(lane: DirectedLane) {
    if (!this.signals.has(lane.endNodeId)) return
    const { approaches } = this.lanes.get(lane.physicalId)!
    const nodeId = lane.endNodeId
    let approach = approaches.get(nodeId)
    if (!approach) {
      approach = { nodeId, count: 0, delaySeconds: 0, queueLength: 0 }
      approaches.set(nodeId, approach)
    }
    return approach
  }

  record(car: SimVehicle, motion: ReturnType<TrafficStep['move']>, traffic: TrafficStep, dt: number) {
    const { vehicle, distance, remaining } = motion
    const lane = this.directed.get(car.currentLaneId)!
    const row = this.lanes.get(lane.physicalId)!
    // 并线时路线索引不变。越界步按弧长比例分摊车秒，终点之后不再累计。
    const crossed = !vehicle || vehicle.currentRouteIndex !== car.currentRouteIndex
    const elapsed = crossed && distance > 0 ? dt*Math.min(1, remaining/distance) : dt
    const limit = traffic.limit(lane.id, car.type)
    recordTravel(row, elapsed, crossed ? remaining : distance, limit)
    const approach = this.approach(lane)
    if (approach) {
      let ref = this.references.get(car.id)
      if (!ref) {
        ref = { speed: car.currentSpeed, elapsed: 0, lead: 0, freeTime: null }
        this.references.set(car.id, ref)
      }
      const next = car.plannedRoute[car.currentRouteIndex + 1]?.laneId
      const loss = travelLoss(ref, car, this.params, limit,
        next ? traffic.limit(next,car.type) : Infinity, remaining, distance, dt, elapsed)
      if (crossed) {
        approach.count++
        // 消除浮点累加对恰好位于 LOS 分界的影响。
        approach.delaySeconds += Math.round(loss*1e9)/1e9
        this.references.delete(car.id)
      }
    }
    if (!crossed) return
    row.exits++
    row.pcu += PCU[car.type]
    if (!vehicle) {
      this.arrivals++
    } else {
      const downstream = this.lanes.get(this.directed.get(vehicle.currentLaneId)!.physicalId)!
      recordTravel(downstream, dt - elapsed, Math.max(0, distance - remaining), traffic.limit(vehicle.currentLaneId, car.type))
    }
  }

  /** 每个相位子步末取样，窗内峰值与窗末排队均按低于 0.5 m/s 的车辆数。 */
  observe(vehicles: Iterable<SimVehicle>) {
    for (const row of this.lanes.values()) {
      row.vehicles = row.queue = 0
      for (const approach of row.approaches.values()) approach.queueLength = 0
    }
    for (const car of vehicles) {
      const lane = this.directed.get(car.currentLaneId)!
      const row = this.lanes.get(lane.physicalId)!
      row.vehicles++
      if (car.currentSpeed >= .5) continue
      row.peak = Math.max(row.peak, ++row.queue)
      const approach = this.approach(lane)
      if (approach) approach.queueLength++
    }
  }

  closeWindow(): LaneMetricSnapshot[] {
    const windowEnd = this.stats.windowEnd + METRIC_WINDOW_SECONDS
    const metrics: LaneMetricSnapshot[] = []
    let seconds = 0, distance = 0, delay = 0, delaySamples = 0, maxQueueLength = 0
    for (const [laneId, row] of this.lanes) {
      const approaches = [...row.approaches.values()]
      const count = approaches.reduce((n,a) => n+a.count, 0)
      const loss = approaches.reduce((n,a) => n+a.delaySeconds, 0)
      const pcuPerHour = row.pcu * HOURLY_FACTOR
      seconds += row.seconds
      distance += row.distance
      delay += loss
      delaySamples += count
      maxQueueLength = Math.max(maxQueueLength, row.peak)
      metrics.push({
        laneId, windowEnd, approaches, vehicleCount: row.vehicles, vehicleSeconds: row.seconds,
        freeFlowSeconds: row.freeSeconds,
        avgSpeed: row.seconds ? row.distance/row.seconds : null,
        density: row.seconds/METRIC_WINDOW_SECONDS * 1000/row.length,
        throughput: row.exits * HOURLY_FACTOR, pcuPerHour, congestionRatio: pcuPerHour/CAPACITY,
        avgDelay: count ? loss/count : null, currentQueueLen: row.queue, maxQueueLen: row.peak,
      })
    }
    this.stats = {
      windowEnd, maxQueueLength, delaySamples, throughput: this.arrivals * HOURLY_FACTOR,
      averageSpeed: seconds ? distance/seconds : null,
      averageDelay: delaySamples ? delay/delaySamples : null,
    }
    this.clearCounters()
    return metrics
  }
}
