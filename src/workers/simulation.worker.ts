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
import type { RuleData, TrafficLightController } from '@/types/traffic-rule'
import type { ODMatrix } from '@/types/simulation'
import {
  DEFAULT_VEHICLE_MIX,
  DEFAULT_FLOW_PER_HOUR,
  VEHICLE_BUFFER_OFFSETS,
  VEHICLE_BUFFER_STRIDE,
  MAX_VEHICLES,
  VEHICLE_SPECS,
} from '@/types/simulation'

import { buildRoutes, type DirectedLane } from '@/services/simulationRoutes'
import { TrafficStep } from '@/services/simulationMotion'

let routes: ReturnType<typeof buildRoutes>

// ============================================================
// Signal State
// ============================================================

interface SignalState {
  controllerId: string
  nodeId: string
  currentStepIndex: number
  timeInCurrentStep: number
  /** Lane IDs that are currently green */
  greenLanes: Set<string>
  /** Is currently in yellow phase */
  isYellow: boolean
  /** Is currently in all-red phase */
  isAllRed: boolean
}

// ============================================================
// Simulation Context
// ============================================================

interface SimContext {
  odMatrix: ODMatrix | null
  idmParams: IDMParams | null
  mobilParams: MOBILParams | null
  vehicleMix: VehicleMixConfig

  signalControllers: Map<string, TrafficLightController>
  seed?: number
  random: () => number
  unserved: SimulationStats['unserved']
  totalVehicles: number

  // Signal states
  signalStates: Map<string, SignalState>

  // Vehicle data
  vehicleBuffer: Float32Array | null
  vehicles: Map<string, SimVehicle>
  completedVehicles: number
  time: number
  running: boolean

  // PID tracker state per vehicle: vehicleId → { integral, prevError }
  pidState: Map<string, { integral: number; prevError: number }>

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
  statsAccumulator: number
}

const ctx: SimContext = {
  odMatrix: null,
  idmParams: null,
  mobilParams: null,
  vehicleMix: DEFAULT_VEHICLE_MIX,

  random: Math.random,
  totalVehicles: 0,
  unserved: {},
  signalControllers: new Map(),
  signalStates: new Map(),

  vehicleBuffer: null,
  vehicles: new Map(),
  pidState: new Map(),
  laneStats: new Map(),
  statsInterval: 5, // compute stats every 5 sim-seconds
  statsAccumulator: 0,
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
  ctx.signalControllers.clear()
  ctx.signalStates.clear()
  for (const set of rules.ruleSets) {
    if (set.trafficLight) ctx.signalControllers.set(set.nodeId, set.trafficLight)
  }

  // Initialize signal states from collected controllers
  for (const [nodeId, tlc] of ctx.signalControllers) {
    const step = tlc.steps[tlc.currentStepIndex]
    const greenLanes = new Set<string>(step?.greenLanes ?? [])
    ctx.signalStates.set(nodeId, {
      controllerId: tlc.id,
      nodeId,
      currentStepIndex: tlc.currentStepIndex,
      timeInCurrentStep: 0,
      greenLanes,
      isYellow: false,
      isAllRed: false,
    })
  }
}

// ============================================================
// Signal State Machine
// ============================================================

function updateSignals(dt: number): void {
  for (const [nodeId, state] of ctx.signalStates) {
    const controller = ctx.signalControllers.get(nodeId)
    if (!controller || controller.steps.length === 0) continue

    state.timeInCurrentStep += dt
    const step = controller.steps[state.currentStepIndex]
    if (!step) continue

    // Determine phase
    const greenDuration = (step.minGreenTime + step.maxGreenTime) / 2
    const yellowDuration = step.yellowTime
    const allRedDuration = step.allRedTime

    if (!state.isYellow && !state.isAllRed && state.timeInCurrentStep >= greenDuration) {
      state.isYellow = true
      state.timeInCurrentStep = 0
      state.greenLanes.clear()
    } else if (state.isYellow && state.timeInCurrentStep >= yellowDuration) {
      state.isYellow = false
      state.isAllRed = true
      state.timeInCurrentStep = 0
    } else if (state.isAllRed && state.timeInCurrentStep >= allRedDuration) {
      state.isAllRed = false
      state.timeInCurrentStep = 0
      // Advance to next step
      state.currentStepIndex = (state.currentStepIndex + 1) % controller.steps.length
      const nextStep = controller.steps[state.currentStepIndex]
      state.greenLanes = new Set(nextStep?.greenLanes ?? [])
    }
  }
}

function mustStop(lane: DirectedLane, car: SimVehicle) {
  const signal = ctx.signalStates.get(lane.endNodeId)
  if (!signal || signal.greenLanes.has(lane.physicalId)) return false
  const stoppingDist = car.currentSpeed ** 2 / (2 * VEHICLE_SPECS[car.type].comfortableDeceleration)
  return !(signal.isYellow && (1-car.progress)*lane.length < stoppingDist * 1.5)
}

function trafficStep() {
  return new TrafficStep(routes, ctx.idmParams!, ctx.mobilParams!, mustStop, ctx.vehicles.values())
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
// PID Tracker for Connector Guidance
// ============================================================

const PID_KP = 1.2
const PID_KI = 0.0
const PID_KD = 0.8

function pidCompute(vehicleId: string, setpoint: number, actual: number): number {
  let state = ctx.pidState.get(vehicleId)
  if (!state) {
    state = { integral: 0, prevError: 0 }
    ctx.pidState.set(vehicleId, state)
  }
  const error = setpoint - actual
  state.integral += error
  // Anti-windup
  state.integral = Math.max(-5, Math.min(5, state.integral))
  const derivative = error - state.prevError
  state.prevError = error
  return PID_KP * error + PID_KI * state.integral + PID_KD * derivative
}

/** Compute lateral offset to follow a LaneConnector through an intersection */
function computeConnectorGuidance(veh: SimVehicle): number | null {
  // Only apply near end of lane (entering intersection zone)
  if (veh.progress < 0.7) return null

  // Find the connector from planned route
  const nextIdx = veh.currentRouteIndex + 1
  if (nextIdx >= veh.plannedRoute.length) return null
  const nextWaypoint = veh.plannedRoute[nextIdx]
  // 变道后以实际进口对应的连接器引导，不再使用原进口的锚点。
  const geo = routes.lanes.get(veh.currentLaneId)
  const connector = geo?.exits.get(nextWaypoint.laneId)
  if (!geo || !connector) return null

  // Compute target lateral offset from connector anchors
  // fromAnchor.x is the lateral position on the source lane
  // The lane center is at offset 0, so fromAnchor relative to center
  // gives us the target offset as the vehicle transitions
  const laneWidth = geo.width

  // Interpolate: at progress=0.7 start tracking, at progress=1.0 fully on connector
  const t = Math.min(1, (veh.progress - 0.7) / 0.3)

  // Target offset = position relative to lane center
  // fromAnchor.x is in world coords; approximate lateral offset from lane center
  // For simplicity: compute the lateral difference between connector entry point and lane center
  const fromAnchorOffset = connector.fromAnchor.x !== undefined ? 0 : 0 // anchors are world XY, not lane-relative

  // Simpler approach: compute lateral offset based on connector direction
  // The connector goes from fromLane to toLane; the lateral offset is determined
  // by the relative position of fromAnchor within the lane width
  // We approximate: target offset = (connector.toAnchor direction) * t
  const dx = connector.toAnchor.x - connector.fromAnchor.x
  const dy = connector.toAnchor.y - connector.fromAnchor.y
  const turnAngle = Math.atan2(dy, dx)

  // For a straight connector: offset ~0, for left turn: negative, for right: positive
  // Scale by progress through intersection zone
  const maxLateralShift = laneWidth * 0.5
  // Classify turn direction by angle (simplified)
  let targetOffset = 0
  if (Math.abs(turnAngle) > 0.3) {
    // Non-straight: lateral shift toward target lane
    targetOffset = turnAngle > 0 ? -maxLateralShift : maxLateralShift
  }
  const setpoint = targetOffset * t

  // PID correction
  return pidCompute(veh.id, setpoint, veh.lateralOffset)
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
    const moved = traffic.move(car, dt, () => computeConnectorGuidance(car))
    if (moved) {
      ctx.vehicles.set(id, moved)
    } else {
      ctx.vehicles.delete(id)
      ctx.pidState.delete(id)
      ctx.completedVehicles++
    }
  }
}

// ============================================================
// Buffer Flush
// ============================================================

function flushToBuffer(): void {
  if (!ctx.vehicleBuffer) return
  let i = 0
  for (const veh of ctx.vehicles.values()) {
    if (i >= MAX_VEHICLES) break
    const base = i * VEHICLE_BUFFER_STRIDE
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
  },

  start(): void {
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
    ctx.pidState.clear()
    ctx.laneStats.clear()
    ctx.statsAccumulator = 0
    ctx.completedVehicles = 0
    if (ctx.vehicleBuffer) ctx.vehicleBuffer.fill(0)
  },

  tick(dt: number): SimulationFrame {
    if (!ctx.running) {
      return {
        time: ctx.time,
        vehicleCount: ctx.vehicles.size,
        stats: {
          totalVehicles: ctx.totalVehicles,
          unserved: ctx.unserved,
          completedVehicles: ctx.completedVehicles,
          averageSpeed: 0,
          averageDelay: 0,
          maxQueueLength: 0,
          throughput: ctx.completedVehicles,
        },
        laneMetrics: [],
      }
    }

    ctx.time += dt

    // 1. Update signal states
    updateSignals(dt)

    // 2. Spawn new vehicles (Poisson)
    const traffic = trafficStep()
    spawnVehicles(traffic, dt)

    // 3. Step all vehicles (IDM + MOBIL + lane transition + connector guidance)
    stepVehicles(traffic, dt)

    // 4. Flush to buffer
    flushToBuffer()

    // 5. Update lane-level rolling stats periodically
    let laneMetricsUpdated = false
    ctx.statsAccumulator += dt
    if (ctx.statsAccumulator >= ctx.statsInterval) {
      ctx.statsAccumulator = 0
      updateLaneStats()
      laneMetricsUpdated = true
    }

    // 6. Aggregate global stats from lane stats
    let totalSpeed = 0
    let totalDelay = 0
    let maxQueue = 0
    let queueCount = 0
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
      queueCount += stats.currentQueueLen
    }

    const count = ctx.vehicles.size
    const avgSpeed = count > 0 ? totalSpeed / count : 0
    const avgDelay = count > 0 ? totalDelay / count : 0

    // 7. Convert laneStats to LaneMetricSnapshot[] (only on stats update cycle)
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
