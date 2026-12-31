export type VehicleType = 'CAR' | 'BUS' | 'TRUCK' | 'BIKE' | 'TRAM'

export interface VehicleSpec {
  type: VehicleType
  maxSpeed: number
  length: number
  width: number
  acceleration: number
  comfortableDeceleration: number
}

export const VEHICLE_SPECS = {} as Record<VehicleType, VehicleSpec>

export interface RouteWaypoint {
  laneId: string
  connectorId?: string
}

export interface RoutePlan {
  waypoints: RouteWaypoint[]
  fromNodeId: string
  toNodeId: string
}

export type LaneChangeState = 'NONE' | 'PREPARING' | 'CHANGING_LEFT' | 'CHANGING_RIGHT'

/** 可重放的初始在途车辆，索引对应 topology.lanes。计划入口可与实际入口不同。 */
export interface InitialVehicle {
  laneIndex: number
  reverse?: boolean
  progress: number
  speed: number
  type: VehicleType
  plannedLaneIndex?: number
  toNodeId?: string
}

export interface SimVehicle {
  id: string
  type: VehicleType
  currentLaneId: string
  progress: number // 车头沿行驶方向的路段里程比例
  currentSpeed: number
  lateralOffset: number
  targetLaneId: string | null
  laneChangeState: LaneChangeState
  laneChangeProgress: number
  plannedRoute: RouteWaypoint[]
  currentRouteIndex: number
  /** 切换路段后，仍沿实际进口选中的连接器驶至出口切口。 */
  enteringConnector?: string
  totalDistanceTraveled: number
  spawnTime: number
}

export interface ODPair {
  fromNodeId: string
  toNodeId: string
  volumePerHour: number
}

export interface ODMatrix {
  pairs: ODPair[]
}

export interface VehicleMixConfig {
  ratios: { type: VehicleType; ratio: number }[]
}

export const DEFAULT_VEHICLE_MIX: VehicleMixConfig = {ratios:[]}

export interface MOBILParams {
  bSafe: number
  politenessFactor: number
  threshold: number
  biasRight: number
}

export const DEFAULT_MOBIL = {} as MOBILParams

export interface IDMParams {
  desiredSpeed: number
  safeTimeHeadway: number
  minGap: number
  maxAcceleration: number
  comfortableDeceleration: number
  delta: number
}

export const DEFAULT_IDM = {} as IDMParams
export let DEFAULT_FLOW_PER_HOUR: number
export let DEFAULT_DURATION: number

export interface SimulationRuntime {
  speedLimit: number
  specs: Record<VehicleType, VehicleSpec>
}

// 只复制影响运行但原先未写入工程的值，不能把当前目录重新绑定到已保存的场景。
export function copyRuntime(source: SimulationRuntime = simulationDefaults()): SimulationRuntime {
  const { speedLimit, specs } = source
  return { speedLimit, specs: structuredClone(specs) }
}

export function checkRuntime(runtime: SimulationRuntime) {
  const types: VehicleType[] = ['CAR', 'BUS', 'TRUCK', 'BIKE', 'TRAM']
  const positive = (n: number) => Number.isFinite(n) && n > 0
  if (!positive(runtime?.speedLimit) || !runtime.specs || Object.keys(runtime.specs).length !== types.length ||
      !types.every(type => {
        const spec = runtime.specs[type]
        return spec?.type === type && [spec.maxSpeed, spec.length, spec.width, spec.acceleration,
          spec.comfortableDeceleration].every(positive)
      })) throw Error('仿真预设的默认限速或车型规格无效')
}

export interface SimulationOptions {
  runtime?: SimulationRuntime
  idm:IDMParams
  mobil:MOBILParams
  flow:number
  duration:number
  seed:number
}

interface SignalTiming {
  minGreenTime:number
  maxGreenTime:number
  yellowTime:number
  allRedTime:number
}

export interface SimulationDefaults extends SimulationOptions, SimulationRuntime {
  mix:VehicleMixConfig
  firstStep:SignalTiming
  nextStep:SignalTiming
}

let installed:SimulationDefaults

export function checkOptions(value:SimulationOptions) {
  const positive = (v:number)=>Number.isFinite(v) && v>0
  if (value?.runtime !== undefined) checkRuntime(value.runtime)
  const idm = value?.idm, mobil = value?.mobil
  if (!idm || !mobil || ![idm.desiredSpeed,idm.safeTimeHeadway,idm.minGap,idm.maxAcceleration,
    idm.comfortableDeceleration,idm.delta,value.duration].every(positive) ||
    ![mobil.bSafe,mobil.politenessFactor,mobil.threshold,value.flow].every(n=>Number.isFinite(n) && n>=0) ||
    !Number.isFinite(mobil.biasRight) || !Number.isSafeInteger(value.seed)) throw Error('仿真配置无效')
}

export function installSimulationDefaults(data:SimulationDefaults) {
  checkOptions(data)
  checkRuntime(data)
  installed = data
  PLAYBACK_SEED = data.seed
  Object.assign(DEFAULT_IDM,data.idm)
  Object.assign(DEFAULT_MOBIL,data.mobil)
  Object.assign(DEFAULT_VEHICLE_MIX,data.mix)
  Object.assign(VEHICLE_SPECS,data.specs)
  DEFAULT_FLOW_PER_HOUR = data.flow
  DEFAULT_DURATION = data.duration
}

export function simulationDefaults():SimulationDefaults {
  return installed
}

export const departureReasons = {
  INVALID_OD: '起终点无效或相同',
  NO_OUTLET: '起点无出向车道',
  NO_ROUTE: '无合法连接路径',
  RESTRICTED: '车型受限',
  BLOCKED: '入口被占用',
  CAPACITY: '车辆数已达上限',
} as const

export type DepartureFailure = keyof typeof departureReasons

export const SIMULATION_STEP_MS = 100
// 限制单次 RPC 工作量，且每批至多跨过一次 5 秒采样边界。
export const MAX_STEPS_PER_BATCH = 20
export let PLAYBACK_SEED:number

export const METRIC_WINDOW_SECONDS = 5
export const HOURLY_FACTOR = 3600 / METRIC_WINDOW_SECONDS

export interface WindowStats {
  windowEnd: number
  averageSpeed: number | null
  averageDelay: number | null
  delaySamples: number
  maxQueueLength: number
  /** 到达计划终点的车辆折算为辆/h。 */
  throughput: number
}

export function emptyWindow(): WindowStats {
  return { windowEnd: 0, averageSpeed: null, averageDelay: null, delaySamples: 0, maxQueueLength: 0, throughput: 0 }
}

export interface SimulationStats extends WindowStats {
  /** 累计发车，未发车需求按原因另计。 */
  totalVehicles: number
  completedVehicles: number
  unserved: Partial<Record<DepartureFailure, number>>
}

/** BOTH 按实际到达端分开累计，同一物理车道可接两个信控口。 */
export interface SignalApproach {
  nodeId: string
  count: number
  delaySeconds: number
  queueLength: number
}

export interface TrajectorySample extends FlightPoint {
  time: number
  id: string
  type: VehicleType
  laneId: string
  segmentId: string
  speed: number
  reverse: boolean
  arrived: boolean
}

export interface LaneMetricSnapshot {
  laneId: string
  windowEnd: number
  /** 窗末瞬时在途数，平均速度按车秒加权。 */
  vehicleCount: number
  vehicleSeconds: number
  /** 在当前车型、期望速度和限速下行驶同样距离的参考车秒，仅用于视口诊断。 */
  freeFlowSeconds?: number
  avgSpeed: number | null // m/s
  density: number         // veh/km
  maxQueueLen: number
  currentQueueLen: number
  throughput: number     // veh/hr
  pcuPerHour: number
  approaches: SignalApproach[]
  avgDelay: number | null // s/veh
  congestionRatio: number // 0-1+
}

export interface SignalFrame {
  nodeId: string
  stepIndex: number
  phase: 'GREEN' | 'YELLOW' | 'ALL_RED'
  elapsed: number
  greenDuration: number
}

/** 仿真坐标，z 为高程。每批只传新增车头样本，换道、改路或跨段时替换剩余导航。 */
export interface FlightPoint { x: number; y: number; z: number }
export interface FlightPlan {
  segments: string[]
  points: (FlightPoint & { progress: number })[] // 后续路段的进度相对当前段累加
}
export interface FlightUpdate {
  id: string
  type: VehicleType
  progress: number
  samples: (FlightPoint & { segmentId: string })[]
  plan?: FlightPlan
}

export interface SimulationFrame {
  flights: FlightUpdate[]
  signals: SignalFrame[]
  /** 普通 ArrayBuffer 模式下随帧传回有效车辆槽位。 */
  vehicleData?: Float32Array
  time: number
  vehicleCount: number
  stats: SimulationStats
  laneMetrics: LaneMetricSnapshot[]  // 只在跨窗时发布
}

export type SimulationStatus = 'STOPPED' | 'RUNNING' | 'PAUSED'

export interface SimulationConfig {
  speedMultiplier: number
  timeStep: number
  maxVehicles: number
  odMatrix: ODMatrix | null
  vehicleMix: VehicleMixConfig
  mobilParams: MOBILParams
  idmParams: IDMParams
  useDefaultRandomFlow: boolean
}

export interface SimulationState {
  status: SimulationStatus
  config: SimulationConfig
  vehicleCount: number
  elapsedSimTime: number
  realFrameTime: number
}

export const VEHICLE_BUFFER_STRIDE = 16
export const VEHICLE_BUFFER_OFFSETS = {
  progress: 0,
  speed: 1,
  lateralOffset: 2,
  laneChangeActive: 3,
  laneIndex: 4,
  typeIndex: 5,
  reverse: 6,
  guided: 7,
  headX: 8,
  headY: 9,
  headZ: 10,
  heading: 11,
  pitch: 12,
  paintIndex: 13,
} as const
export const MAX_VEHICLES = 1000
