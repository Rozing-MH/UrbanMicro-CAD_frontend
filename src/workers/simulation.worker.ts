import { expose } from 'comlink'
import type {
  SimVehicle,
  IDMParams,
  MOBILParams,
  SimulationFrame,
  VehicleMixConfig,
  VehicleType,
  InitialVehicle,
  RouteWaypoint,
  SimulationStats,
  DepartureFailure,
  LaneMetricSnapshot,
} from '@/types/simulation'
import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import type { ODMatrix } from '@/types/simulation'
import {
  DEFAULT_VEHICLE_MIX,
  DEFAULT_FLOW_PER_HOUR,
  VEHICLE_BUFFER_OFFSETS,
  VEHICLE_BUFFER_STRIDE,
  MAX_VEHICLES,
  MAX_STEPS_PER_BATCH,
  SIMULATION_STEP_MS,
  VEHICLE_SPECS,
} from '@/types/simulation'

import { SignalClock } from '@/services/simulationSignals'
import { trackHeading, type GuideTracker } from '@/services/connectorGuide'
import { buildRoutes } from '@/services/simulationRoutes'
import { TrafficStep } from '@/services/simulationMotion'

let routes: ReturnType<typeof buildRoutes>

// ============================================================
// Simulation Context
// ============================================================

interface SimContext {
  odMatrix: ODMatrix | null
  idmParams: IDMParams | null
  mobilParams: MOBILParams | null
  vehicleMix: VehicleMixConfig

  seed?: number
  initial?: InitialVehicle[]
  random: () => number
  unserved: SimulationStats['unserved']
  totalVehicles: number

  // Signal states
  signalStates: Map<string, SignalClock>

  // Vehicle data
  vehicleBuffer: Float32Array | null
  vehicles: Map<string, SimVehicle>
  completedVehicles: number
  time: number
  running: boolean

  trackers: Map<string, GuideTracker>

  // Lane-level rolling statistics
  laneStats: Map<string, {
    vehicleCount: number
    totalSpeed: number
    maxQueueLen: number
    currentQueueLen: number
    throughput: number
    totalDelay: number
  }>
  statsInterval: number
}

const ctx: SimContext = {
  odMatrix: null,
  idmParams: null,
  mobilParams: null,
  vehicleMix: DEFAULT_VEHICLE_MIX,

  random: Math.random,
  totalVehicles: 0,
  unserved: {},
  signalStates: new Map(),

  vehicleBuffer: null,
  vehicles: new Map(),
  trackers: new Map(),
  laneStats: new Map(),
  statsInterval: 5, // compute stats every 5 sim-seconds
  completedVehicles: 0,
  time: 0,
  running: false,
}

const VEHICLE_TYPES: VehicleType[] = ['CAR', 'BUS', 'TRUCK', 'BIKE', 'TRAM']

// ============================================================
// Index Building
// ============================================================

function buildIndices(topology: TopologyData, rules: RuleData): void {
  routes = buildRoutes(topology, rules)
  ctx.signalStates.clear()
  for (const set of rules.ruleSets) {
    const light = set.trafficLight
    if (!light) continue
    for (const step of light.steps) {
      if (![step.minGreenTime,step.maxGreenTime,step.yellowTime,step.allRedTime].every(Number.isFinite) ||
          step.minGreenTime<=0 || step.maxGreenTime<step.minGreenTime || step.yellowTime<=0 || step.allRedTime<0) {
        throw Error('信号步阶时长无效')
      }
    }
    ctx.signalStates.set(set.nodeId, new SignalClock(light))
  }
}

function trafficStep() {
  return new TrafficStep(routes, ctx.idmParams!, ctx.mobilParams!,
    (lane,car) => ctx.signalStates.get(lane.endNodeId)?.mustStop(lane,car) ?? false, ctx.vehicles.values())
}

// ============================================================
// Poisson Vehicle Spawning
// ============================================================

function demandRandom(seed?: number): () => number {
  if (seed === undefined) return Math.random
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function sampleVehicleType(): VehicleType {
  const r = ctx.random()
  let acc = 0
  for (const item of ctx.vehicleMix.ratios) {
    acc += item.ratio
    if (r < acc) return item.type
  }
  return 'CAR'
}

function addVehicle(traffic: TrafficStep, type: VehicleType, plannedRoute: RouteWaypoint[],
  currentLaneId = plannedRoute[0].laneId, progress = 0, speed = 5) {
  const id = 'v_' + ++ctx.totalVehicles
  const car: SimVehicle = {
    id, type, currentLaneId, plannedRoute, progress,
    currentSpeed: Math.min(speed, traffic.limit(currentLaneId, type)), lateralOffset: 0,
    targetLaneId: null, laneChangeState: 'NONE', laneChangeProgress: 0,
    currentRouteIndex: 0, totalDistanceTraveled: 0, spawnTime: ctx.time,
  }
  ctx.vehicles.set(id, car)
  traffic.add(car)
}

function loadInitial(initial: InitialVehicle[]) {
  const traffic = trafficStep()
  const lanes = [...routes.lanes.values()]
  for (const {laneIndex, reverse = false, plannedLaneIndex = laneIndex, toNodeId, type, progress, speed} of initial) {
    const lane = lanes.find(l => l.bufferIndex === laneIndex && l.reverse === reverse)
    const start = lanes.find(l => l.bufferIndex === plannedLaneIndex && l.reverse === reverse)
    if (!lane || !start || lane.startNodeId !== start.startNodeId || lane.endNodeId !== start.endNodeId ||
        !(progress >= 0 && progress < 1) || !Number.isFinite(speed) || speed < 0 ||
        !routes.allows(lane.id,type) || ctx.vehicles.size >= MAX_VEHICLES) throw Error('初始车辆无效')
    const plan = routes.fromLane(start.id,toNodeId ?? start.endNodeId,type)
    if (!plan) throw Error('初始车辆没有合法计划路线')
    addVehicle(traffic,type,plan,lane.id,progress,speed)
  }
}

function rejectDeparture(reason: DepartureFailure) {
  ctx.unserved[reason] = (ctx.unserved[reason] ?? 0) + 1
}

function attemptDeparture(traffic: TrafficStep, from: string, to?: string) {
  const type = sampleVehicleType()
  const plannedRoute = routes.plan(from, to, type, (id,path) => traffic.entranceClear(id,type,path), ctx.random)
  if (typeof plannedRoute === 'string') return rejectDeparture(plannedRoute)
  if (ctx.vehicles.size >= MAX_VEHICLES) return rejectDeparture('CAPACITY')
  addVehicle(traffic,type,plannedRoute)
}

function spawnVehicles(traffic: TrafficStep, dt: number): void {
  if (!ctx.odMatrix || dt <= 0) return
  const pairs = ctx.odMatrix.pairs
  if (!pairs.length) {
    const probability = -Math.expm1(-DEFAULT_FLOW_PER_HOUR * dt / 3600)
    for (const from of routes.starts.keys()) {
      if (ctx.random() < probability) attemptDeparture(traffic,from)
    }
    return
  }
  for (const { fromNodeId, toNodeId, volumePerHour } of pairs) {
    if (!(volumePerHour > 0)) continue
    if (ctx.random() < -Math.expm1(-volumePerHour * dt / 3600)) attemptDeparture(traffic,fromNodeId, toNodeId ?? '')
  }
}

// ============================================================
// Connector guidance
// ============================================================

function guidePose(car: SimVehicle, dt: number) {
  const lane = routes.lanes.get(car.currentLaneId)!
  const arc = car.progress*lane.length
  const next = car.plannedRoute[car.currentRouteIndex+1]?.laneId
  let id: string | undefined, fraction = 0
  if (arc<lane.startCut && car.enteringConnector) {
    id = car.enteringConnector
    fraction = .5 + .5*arc/lane.startCut
  } else if (next && lane.endCut>0 && arc>=lane.length-lane.endCut) {
    id = lane.exits.get(next)?.id
    fraction = .5*(1-(lane.length-arc)/lane.endCut)
  }
  const guide = id && routes.guides.get(id)
  if (!id || !guide) {
    ctx.trackers.delete(car.id)
    return
  }
  const pose = guide.sample(fraction)
  const tracker = trackHeading(ctx.trackers.get(car.id),id,pose.heading,dt)
  ctx.trackers.set(car.id,tracker)
  return {...pose,heading:tracker.heading}
}

// ============================================================
// Lane-Level Rolling Statistics
// ============================================================

function updateLaneStats(): void {
  // Reset per-lane counters
  for (const [laneId, stats] of ctx.laneStats) {
    stats.vehicleCount = 0
    stats.totalSpeed = 0
    stats.currentQueueLen = 0
  }

  // Aggregate from vehicles
  for (const veh of ctx.vehicles.values()) {
    const lane = routes.lanes.get(veh.currentLaneId)!
    let stats = ctx.laneStats.get(lane.physicalId)
    if (!stats) {
      stats = { vehicleCount: 0, totalSpeed: 0, maxQueueLen: 0, currentQueueLen: 0, throughput: 0, totalDelay: 0 }
      ctx.laneStats.set(lane.physicalId, stats)
    }
    stats.vehicleCount++
    stats.totalSpeed += veh.currentSpeed
    if (veh.currentSpeed < 0.5) {
      stats.currentQueueLen++
    }
    // Delay: difference between desired travel time and actual
    const restriction = routes.restrictions.get(veh.currentLaneId)
    const speedLimitMs = restriction?.speedLimit && restriction.speedLimit > 0
      ? restriction.speedLimit / 3.6
      : VEHICLE_SPECS[veh.type].maxSpeed / 3.6
    const delay = Math.max(0, speedLimitMs - veh.currentSpeed)
    stats.totalDelay += delay
  }

  // Update max queue & reset current queue
  for (const stats of ctx.laneStats.values()) {
    if (stats.currentQueueLen > stats.maxQueueLen) {
      stats.maxQueueLen = stats.currentQueueLen
    }
  }
}

// ============================================================
// Vehicle Step
// ============================================================

function stepVehicles(traffic: TrafficStep, dt: number): void {
  for (const car of ctx.vehicles.values()) traffic.prepare(car)
  for (const [id, car] of ctx.vehicles) {
    const moved = traffic.move(car, dt)
    if (moved) {
      ctx.vehicles.set(id, moved)
    } else {
      ctx.vehicles.delete(id)
      ctx.trackers.delete(id)
      ctx.completedVehicles++
    }
  }
  // move 只在抵达计划终点时返回 null。堵塞或无合法出口的车仍在途。
  if (ctx.totalVehicles !== ctx.vehicles.size + ctx.completedVehicles) throw Error('仿真车辆计数不守恒')
}

// ============================================================
// Buffer Flush
// ============================================================

function flushToBuffer(dt: number): void {
  if (!ctx.vehicleBuffer) return
  let i = 0
  for (const veh of ctx.vehicles.values()) {
    if (i >= MAX_VEHICLES) break
    const base = i * VEHICLE_BUFFER_STRIDE
    const pose = guidePose(veh,dt)
    const slot = VEHICLE_BUFFER_OFFSETS
    ctx.vehicleBuffer[base + slot.guided] = Number(!!pose)
    if (pose) {
      ctx.vehicleBuffer[base + slot.headX] = pose.x
      ctx.vehicleBuffer[base + slot.headY] = pose.y
      ctx.vehicleBuffer[base + slot.headZ] = pose.z
      ctx.vehicleBuffer[base + slot.heading] = pose.heading
      ctx.vehicleBuffer[base + slot.pitch] = pose.pitch
    } else {
      ctx.vehicleBuffer.fill(0, base + slot.headX, base + slot.pitch + 1)
    }
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.progress] = veh.progress
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.speed] = veh.currentSpeed
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.lateralOffset] = veh.lateralOffset
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.laneChangeActive] = veh.laneChangeState === 'NONE' ? 0 : 1
    const lane = routes.lanes.get(veh.currentLaneId)!
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.laneIndex] = lane.bufferIndex
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.reverse] = Number(lane.reverse)
    ctx.vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.typeIndex] = Math.max(0, VEHICLE_TYPES.indexOf(veh.type))
    i++
  }
  // Zero out remaining buffer slots
  const usedSlots = i * VEHICLE_BUFFER_STRIDE
  const totalSlots = MAX_VEHICLES * VEHICLE_BUFFER_STRIDE
  if (usedSlots < totalSlots) {
    ctx.vehicleBuffer.fill(0, usedSlots, totalSlots)
  }
}

// ============================================================
// Worker API
// ============================================================

function advanceStep(dt: number) {
  // 消除 0.1 反复相加使 5 秒采样晚一步的问题。
  ctx.time = Math.round((ctx.time + dt) * 1e9) / 1e9
  let remaining = dt
  // 按相位边界拆分运动，以边界时刻的车辆判定感应和黄灯。每个外部步只抽一次需求。
  while (remaining>1e-9) {
    let slice = remaining
    for (const clock of ctx.signalStates.values()) slice = Math.min(slice,clock.remaining())
    const traffic = trafficStep()
    if (remaining===dt) spawnVehicles(traffic,dt)
    stepVehicles(traffic,slice)
    for (const clock of ctx.signalStates.values()) {
      clock.advance(slice,ctx.vehicles,routes.lanes,ctx.idmParams!.comfortableDeceleration)
    }
    remaining -= slice
  }
}

const simApi = {
  init(
    topology: TopologyData,
    rules: RuleData,
    odMatrix: ODMatrix,
    idmParams: IDMParams,
    mobilParams: MOBILParams,
    vehicleMix: VehicleMixConfig,
    sharedBuffer: SharedArrayBuffer | ArrayBuffer,
    seed?: number,
    initial?: InitialVehicle[],
  ): void {
    ctx.seed = seed
    ctx.initial = undefined
    simApi.reset()
    if (Object.values(idmParams).some(v => !Number.isFinite(v) || v <= 0) ||
        [mobilParams.bSafe, mobilParams.politenessFactor, mobilParams.threshold].some(v => !Number.isFinite(v) || v < 0)) {
      throw Error('IDM 参数须为正数，MOBIL 安全减速度、礼让因子和阈值不能为负')
    }
    ctx.odMatrix = odMatrix
    ctx.idmParams = idmParams
    ctx.mobilParams = mobilParams
    ctx.vehicleMix = vehicleMix
    ctx.vehicleBuffer = new Float32Array(sharedBuffer)
    buildIndices(topology, rules)
    if (initial?.length) loadInitial(initial)
    ctx.initial = initial
  },

  start(): void {
    if (!ctx.time && !ctx.totalVehicles && ctx.initial?.length) loadInitial(ctx.initial)
    ctx.running = true
  },

  pause(): void {
    ctx.running = false
  },

  reset(): void {
    ctx.running = false
    ctx.time = 0
    ctx.vehicles.clear()
    ctx.random = demandRandom(ctx.seed)
    ctx.totalVehicles = 0
    ctx.unserved = {}
    ctx.trackers.clear()
    for (const clock of ctx.signalStates.values()) clock.reset()
    ctx.laneStats.clear()
    ctx.completedVehicles = 0
    if (ctx.vehicleBuffer) ctx.vehicleBuffer.fill(0)
  },

  tick(dt: number, steps = 1): SimulationFrame {
    if (!Number.isFinite(dt) || dt<0) throw Error('仿真步长无效')
    if (!Number.isInteger(steps) || steps<1 || steps>MAX_STEPS_PER_BATCH ||
        (steps>1 && dt!==SIMULATION_STEP_MS/1000)) throw Error('仿真批次无效')
    let laneMetricsUpdated = false
    if (ctx.running && dt>0) {
      for (let i = 1; i <= steps; i++) {
        const previous = ctx.time
        advanceStep(dt)
        // 引导跟踪有历史状态，批内也必须逐步积分。只有末步发布车辆槽。
        if (i === steps) {
          flushToBuffer(dt)
        } else {
          for (const vehicle of ctx.vehicles.values()) guidePose(vehicle, dt)
        }
        if (Math.floor(ctx.time / ctx.statsInterval) !== Math.floor(previous / ctx.statsInterval)) {
          updateLaneStats()
          laneMetricsUpdated = true
        }
      }
    }

    // Aggregate global stats from lane stats
    let totalSpeed = 0
    let totalDelay = 0
    let maxQueue = 0
    for (const veh of ctx.vehicles.values()) {
      totalSpeed += veh.currentSpeed
      const restriction = routes.restrictions.get(veh.currentLaneId)
      const speedLimitMs = restriction?.speedLimit && restriction.speedLimit > 0
        ? restriction.speedLimit / 3.6
        : VEHICLE_SPECS[veh.type].maxSpeed / 3.6
      totalDelay += Math.max(0, speedLimitMs - veh.currentSpeed)
    }
    for (const stats of ctx.laneStats.values()) {
      if (stats.maxQueueLen > maxQueue) maxQueue = stats.maxQueueLen
    }

    const count = ctx.vehicles.size
    const avgSpeed = count > 0 ? totalSpeed / count : 0
    const avgDelay = count > 0 ? totalDelay / count : 0

    // Convert laneStats to LaneMetricSnapshot[] (only on stats update cycle)
    const laneMetrics: LaneMetricSnapshot[] = []
    if (laneMetricsUpdated) {
      for (const [laneId, st] of ctx.laneStats) {
        const laneLength = routes.lengths.get(laneId)!
        const vc = Math.max(st.vehicleCount, 1)
        const densityPerKm = (st.vehicleCount / laneLength) * 1000
        const capacityPerHour = (laneLength / (laneLength > 0 ? 2.0 : 1)) * 3600 / (laneLength > 0 ? 2.0 : 1) // rough: 1800 veh/hr/lane
        const congestionRatio = capacityPerHour > 0 ? ((st.vehicleCount / laneLength) * 1000) / (capacityPerHour / 1000) : 0
        laneMetrics.push({
          laneId,
          vehicleCount: st.vehicleCount,
          avgSpeed: st.totalSpeed / vc,
          maxQueueLen: st.maxQueueLen,
          currentQueueLen: st.currentQueueLen,
          throughput: st.throughput,
          avgDelay: st.totalDelay / vc,
          congestionRatio: Math.min(congestionRatio, 2.0),
        })
      }
    }

    return {
      signals: Array.from(ctx.signalStates.values(),clock => clock.snapshot()),
      time: ctx.time,
      vehicleCount: count,
      vehicleData: ctx.vehicleBuffer?.buffer instanceof ArrayBuffer
        ? ctx.vehicleBuffer.slice(0, count * VEHICLE_BUFFER_STRIDE)
        : undefined,
      stats: {
        totalVehicles: ctx.totalVehicles,
        unserved: ctx.unserved,
        completedVehicles: ctx.completedVehicles,
        averageSpeed: avgSpeed,
        averageDelay: avgDelay,
        maxQueueLength: maxQueue,
        throughput: ctx.completedVehicles,
      },
      laneMetrics,
    }
  },

  getVehicleCount(): number {
    return ctx.vehicles.size
  },
}

expose(simApi)

export type SimulationWorkerApi = typeof simApi
