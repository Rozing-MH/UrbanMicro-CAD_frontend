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
  installSimulationDefaults, simulationDefaults, VEHICLE_SPECS,
  VEHICLE_BUFFER_OFFSETS,
  VEHICLE_BUFFER_STRIDE,
  MAX_VEHICLES,
  MAX_STEPS_PER_BATCH,
  SIMULATION_STEP_MS,
  METRIC_WINDOW_SECONDS,
  emptyWindow,
} from '@/types/simulation'

import type { TrajectorySample } from '@/types/simulation'
import { flightSampler, guidance } from '@/services/flightLineService'
import { SignalClock, signalStopCheck } from '@/services/simulationSignals'
import { trackHeading, type GuideTracker } from '@/services/connectorGuide'
import { buildRoutes } from '@/services/simulationRoutes'
import { SimulationMetrics } from '@/services/simulationMetrics'
import { TrafficStep } from '@/services/simulationMotion'
import { carPaintIndex } from '@/utils/carPaint'

let routes: ReturnType<typeof buildRoutes>
const entryMix = new Map<string,VehicleMixConfig['ratios']>()
// 轨迹单独保留两个窗口，只有用户下载时才跨线程复制。
let collecting: TrajectorySample[] = []
let completed: TrajectorySample[] = []
let flights: ReturnType<typeof flightSampler>
let lastFlights: SimulationFrame['flights'] = []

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

  metrics?: SimulationMetrics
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
  // 先按入口准入筛选，再按剩余车型的相对比例抽取。全部受限时仍交给寻路报告拒发。
  entryMix.clear()
  for (const [node,lanes] of routes.starts) {
    const eligible = ctx.vehicleMix.ratios.filter(r=>r.ratio>0 && lanes.some(l=>routes.allows(l.id,r.type)))
    const total = eligible.reduce((sum,r)=>sum+r.ratio,0)
    if (total>0) entryMix.set(node,eligible.map(r=>({type:r.type,ratio:r.ratio/total})))
  }
  flights = flightSampler(topology, routes)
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
    signalStopCheck(routes,ctx.signalStates,ctx.vehicles.values()), ctx.vehicles.values())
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

function sampleVehicleType(from:string): VehicleType {
  const ratios=entryMix.get(from) ?? ctx.vehicleMix.ratios
  const r = ctx.random()
  let acc = 0
  for (const item of ratios) {
    acc += item.ratio
    if (r < acc) return item.type
  }
  return ratios.at(-1)?.type ?? 'CAR'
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
  const lane = routes.lanes.get(currentLaneId)!
  flights.record(car, guidance(routes, lane, progress*lane.length, undefined, plannedRoute[1]?.laneId)?.pose)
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
  const type = sampleVehicleType(from)
  const plannedRoute = routes.plan(from, to, type, (id,path) => traffic.entranceClear(id,type,path), ctx.random)
  if (typeof plannedRoute === 'string') return rejectDeparture(plannedRoute)
  if (ctx.vehicles.size >= MAX_VEHICLES) return rejectDeparture('CAPACITY')
  addVehicle(traffic,type,plannedRoute)
}

let defaultFlow:number

function spawnVehicles(traffic: TrafficStep, dt: number): void {
  if (!ctx.odMatrix || dt <= 0) return
  const pairs = ctx.odMatrix.pairs
  if (!pairs.length) {
    const probability = -Math.expm1(-defaultFlow * dt / 3600)
    for (const from of routes.defaultStarts.keys()) {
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
  const guide = guidance(routes,lane,arc,car.enteringConnector,next)
  if (!guide) {
    ctx.trackers.delete(car.id)
    return
  }
  const { id, pose } = guide
  const tracker = trackHeading(ctx.trackers.get(car.id),id,pose.heading,dt)
  ctx.trackers.set(car.id,tracker)
  return {...pose,heading:tracker.heading}
}

// ============================================================
// Vehicle Step
// ============================================================

function stepVehicles(traffic: TrafficStep, dt: number, start: number, lastSlice: boolean): void {
  for (const car of ctx.vehicles.values()) traffic.prepare(car)
  for (const [id, car] of ctx.vehicles) {
    const motion = traffic.move(car, dt)
    ctx.metrics!.record(car, motion, traffic, dt)
    const moved = motion.vehicle
    // 与车秒分摊共用越界比例。终点记录车头的实际到达时刻，不延伸到整步末。
    const sample = moved ?? { ...car, progress: 1, currentSpeed: motion.arrivalSpeed! }
    const lane = routes.lanes.get(sample.currentLaneId)!
    const next = sample.plannedRoute[sample.currentRouteIndex+1]?.laneId
    const pose = guidance(routes, lane, sample.progress*lane.length, sample.enteringConnector, next)?.pose
    const elapsed = !moved && motion.distance > 0 ? dt*Math.min(1,motion.remaining/motion.distance) : dt
    collecting.push({
      ...flights.record(sample, pose, !!moved && lastSlice),
      time: Math.round((start+elapsed)*1e9)/1e9, id, type: car.type,
      laneId: lane.physicalId, reverse: lane.reverse, speed: sample.currentSpeed, arrived: !moved,
    })
    if (moved) {
      ctx.vehicles.set(id, moved)
    } else {
      ctx.vehicles.delete(id)
      flights.remove(id)
      ctx.trackers.delete(id)
      ctx.completedVehicles++
    }
  }
  // 只在抵达计划终点时移除车辆。堵塞或无合法出口的车仍在途。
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
    ctx.vehicleBuffer[base + slot.paintIndex] = veh.type === 'CAR' ? carPaintIndex(veh.id) : 0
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
  const metrics = ctx.metrics!
  let snapshot: LaneMetricSnapshot[] | undefined
  const previous = ctx.time
  // 消除 0.1 反复相加使 5 秒采样晚一步的问题。
  ctx.time = Math.round((ctx.time + dt) * 1e9) / 1e9
  let remaining = dt
  // 按相位边界拆分运动，以边界时刻的车辆判定感应和黄灯。每个外部步只抽一次需求。
  while (remaining>1e-9) {
    const toBoundary = metrics.stats.windowEnd + METRIC_WINDOW_SECONDS - (previous + dt - remaining)
    let slice = toBoundary < remaining - 1e-9 ? toBoundary : remaining
    for (const clock of ctx.signalStates.values()) slice = Math.min(slice,clock.remaining())
    const traffic = trafficStep()
    if (remaining===dt) spawnVehicles(traffic,dt)
    stepVehicles(traffic, slice, previous + dt - remaining, remaining - slice <= 1e-9)
    metrics.observe(ctx.vehicles.values())
    if (slice >= toBoundary - 1e-9) {
      snapshot = metrics.closeWindow()
      completed = collecting
      collecting = []
    }
    for (const clock of ctx.signalStates.values()) {
      clock.advance(slice,ctx.vehicles,routes.lanes,ctx.idmParams!.comfortableDeceleration)
    }
    remaining -= slice
  }
  return snapshot
}

const simApi = {
  installSimulationDefaults,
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
    flow=DEFAULT_FLOW_PER_HOUR,
    specs=simulationDefaults().specs,
  ): void {
    Object.assign(VEHICLE_SPECS, specs)
    defaultFlow = flow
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
    const signals = topology.nodes.filter(n => n.connectedSegmentIds.length >= 2 && ctx.signalStates.has(n.id))
    ctx.metrics = new SimulationMetrics(routes.lanes, new Set(signals.map(n => n.id)), idmParams)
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
    flights?.reset()
    collecting = []
    completed = []
    lastFlights = []
    ctx.random = demandRandom(ctx.seed)
    ctx.totalVehicles = 0
    ctx.unserved = {}
    ctx.trackers.clear()
    for (const clock of ctx.signalStates.values()) clock.reset()
    ctx.metrics?.reset()
    ctx.completedVehicles = 0
    if (ctx.vehicleBuffer) ctx.vehicleBuffer.fill(0)
  },

  tick(dt: number, steps = 1): SimulationFrame {
    if (!Number.isFinite(dt) || dt<0 || dt>METRIC_WINDOW_SECONDS) throw Error('仿真步长无效')
    if (!Number.isInteger(steps) || steps<1 || steps>MAX_STEPS_PER_BATCH ||
        (steps>1 && dt!==SIMULATION_STEP_MS/1000)) throw Error('仿真批次无效')
    let laneMetrics: LaneMetricSnapshot[] = []
    if (ctx.running && dt>0) {
      for (let i = 1; i <= steps; i++) {
        laneMetrics = advanceStep(dt) ?? laneMetrics
        // 引导跟踪有历史状态，批内也必须逐步积分。只有末步发布车辆槽。
        if (i === steps) {
          flushToBuffer(dt)
        } else {
          for (const vehicle of ctx.vehicles.values()) guidePose(vehicle, dt)
        }
      }
      lastFlights = Array.from(ctx.vehicles.values(), flights.publish)
    }

    const count = ctx.vehicles.size
    return {
      flights: lastFlights,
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
        ...(ctx.metrics?.stats ?? emptyWindow()),
      },
      laneMetrics,
    }
  },

  trajectory(windowEnd: number): TrajectorySample[] {
    if (!windowEnd || ctx.metrics?.stats.windowEnd !== windowEnd) throw Error('评估窗口已变化，请重新导出')
    return completed
  },

  getVehicleCount(): number {
    return ctx.vehicles.size
  },
}

expose(simApi)

export type SimulationWorkerApi = typeof simApi
