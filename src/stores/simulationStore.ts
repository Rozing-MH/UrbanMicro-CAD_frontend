import { defineStore } from 'pinia'
import { ref, computed, shallowRef } from 'vue'
import type { Remote } from 'comlink'
import { getSimulationWorker } from '@/workers'
import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import type {
  ODMatrix,
  IDMParams,
  MOBILParams,
  SimulationStats,
  SimulationFrame,
  LaneMetricSnapshot,
  VehicleMixConfig,
} from '@/types/simulation'
import type { SimulationWorkerApi } from '@/workers/simulation.worker'
import {
  emptyWindow,
  DEFAULT_DURATION,
  type SimulationOptions,
  type SimulationRuntime,
  simulationDefaults, copyRuntime,
  DEFAULT_IDM,
  DEFAULT_FLOW_PER_HOUR,
  DEFAULT_MOBIL,
  DEFAULT_VEHICLE_MIX,
  MAX_STEPS_PER_BATCH,
  PLAYBACK_SEED,
  SIMULATION_STEP_MS,
  VEHICLE_BUFFER_STRIDE,
  MAX_VEHICLES,
} from '@/types/simulation'
import { mergeFlights, type FlightTrack } from '@/services/flightLineService'
import { storeEventBus } from '@/stores/storeEventBus'

/** Default timeout for Worker RPC calls (ms) */
const WORKER_RPC_TIMEOUT = 30_000

/**
 * Wrap a Worker RPC promise with a timeout guard.
 * Rejects with a descriptive error if the Worker doesn't respond in time.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Worker ${label} 超时 (${ms}ms)`)), ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

export type SimState = 'IDLE' | 'RUNNING' | 'PAUSED' | 'FINISHED'

export const useSimulationStore = defineStore('simulation', () => {
  const state = ref<SimState>('IDLE')
  const currentTime = ref(0)
  const simulatedDuration = ref(DEFAULT_DURATION)
  const seed = ref(PLAYBACK_SEED)
  // 路由守卫或测试观察器可在目录加载前创建 Store，首次使用时再取预设。
  const projectRuntime = shallowRef<SimulationRuntime>()
  const runtime = computed(() => projectRuntime.value ?? copyRuntime())
  const defaultFlow = ref(DEFAULT_FLOW_PER_HOUR)
  const timeScale = ref(1)
  const vehicleCount = ref(0)
  const flights = shallowRef(new Map<string, FlightTrack>())

  const odMatrix = ref<ODMatrix>({
    pairs: [],
  })

  const idmParams = ref<IDMParams>({ ...DEFAULT_IDM })
  const mobilParams = ref<MOBILParams>({ ...DEFAULT_MOBIL })
  const vehicleMix = ref({ ...DEFAULT_VEHICLE_MIX })

  const stats = ref<SimulationStats>({
    totalVehicles: 0,
    completedVehicles: 0,
    unserved: {},
    ...emptyWindow(),
  })

  const signals = shallowRef(new Map<string,SimulationFrame['signals'][number]>())
  const laneMetrics = ref<LaneMetricSnapshot[]>([])

  /** Latest non-empty lane metrics (avoids UI flicker on empty-tick frames) */
  const lastLaneMetrics = computed(() =>
    laneMetrics.value.length > 0 ? laneMetrics.value : [],
  )

  /** Whether SharedArrayBuffer is available (requires COOP/COEP headers) */
  const sharedBufferSupported = typeof SharedArrayBuffer !== 'undefined'

  let sharedBuffer: SharedArrayBuffer | ArrayBuffer | null = null
  let vehicleView: Float32Array | null = null
  let worker: Remote<SimulationWorkerApi> | null = null
  let lastTickAt = 0
  let pendingMs = 0
  let pausing = false
  let ticking = false
  let initializedInput: string | null = null
  // 工程替换或重置后，旧 Worker 调用不得重新启动仿真或写入上一场景的帧。
  let generation = 0

  const isRunning = computed(() => state.value === 'RUNNING')
  const progress = computed(() =>
    simulatedDuration.value > 0 ? currentTime.value / simulatedDuration.value : 0,
  )

  /**
   * Initialize the vehicle buffer.
   * Uses SharedArrayBuffer when available (zero-copy Worker→main transfer),
   * falls back to a regular ArrayBuffer (Worker copies data each tick).
   */
  function initSharedBuffer(): SharedArrayBuffer | ArrayBuffer {
    const byteLength = MAX_VEHICLES * VEHICLE_BUFFER_STRIDE * 4
    if (sharedBufferSupported) {
      sharedBuffer = new SharedArrayBuffer(byteLength)
    } else {
      sharedBuffer = new ArrayBuffer(byteLength)
    }
    vehicleView = new Float32Array(sharedBuffer)
    return sharedBuffer
  }

  function getSharedBuffer(): SharedArrayBuffer | ArrayBuffer | null {
    return sharedBuffer
  }

  function getVehicleView(): Float32Array | null {
    return vehicleView
  }

  function setState(s: SimState): void {
    state.value = s
  }

  function options(): SimulationOptions {
    return { idm:{...idmParams.value},mobil:{...mobilParams.value},duration:simulatedDuration.value,
      flow:defaultFlow.value,seed:seed.value,runtime:runtime.value }
  }

  function restoreOptions(data:SimulationOptions = simulationDefaults()) {
    projectRuntime.value = copyRuntime(data.runtime)
    idmParams.value = {...data.idm}
    mobilParams.value = {...data.mobil}
    simulatedDuration.value = data.duration
    defaultFlow.value = data.flow
    seed.value = data.seed
  }

  function simulationKey(topology: TopologyData, rules: RuleData) {
    return JSON.stringify(
      { topology, rules, od: odMatrix.value, ...options(), mix: vehicleMix.value },
      (key, value) => key === 'meshData' ? undefined : value,
    )
  }

  function matchesInput(topology: TopologyData, rules: RuleData) {
    return initializedInput === simulationKey(topology, rules)
  }

  async function trajectory(end: number) {
    if (!worker) throw Error('仿真尚未启动')
    const session = generation
    const rows = await withTimeout(worker.trajectory(end), WORKER_RPC_TIMEOUT, 'trajectory')
    if (session !== generation) throw Error('仿真已变化，请重新导出')
    return rows
  }

  async function start(topology: TopologyData, rules: RuleData): Promise<void> {
    if (state.value === 'RUNNING') return
    const session = ++generation
    if (!sharedBuffer) initSharedBuffer()
    if (!sharedBuffer) return
    try {
      const current = getSimulationWorker()
      // Pinia 嵌套代理不能 postMessage。只打包 JSON 领域数据，排除渲染缓存和共享缓冲区。
      const input = simulationKey(topology, rules)
      const resume = state.value === 'PAUSED' && current === worker && initializedInput === input
      worker = current
      if (!resume) {
        clearPlayback()
        const data = JSON.parse(input)
        await withTimeout(
          worker.init(data.topology, data.rules, data.od, data.idm, data.mobil, data.mix, sharedBuffer, data.seed, undefined, data.flow, data.runtime.specs),
          WORKER_RPC_TIMEOUT, 'init',
        )
        if (session !== generation) return
        initializedInput = input
      }
      await withTimeout(worker.start(), WORKER_RPC_TIMEOUT, 'start')
      if (session !== generation) return
      state.value = 'RUNNING'
      lastTickAt = performance.now()
      storeEventBus.emit('simulation:started', { topology, rules })
      storeEventBus.emit('simulation:state-changed', { running: true })
    } catch (err) {
      if (session !== generation) return
      // Roll back to IDLE on init/start failure
      state.value = 'IDLE'
      storeEventBus.emit('simulation:state-changed', { running: false })
      throw err
    }
  }

  // 每次变速前按旧倍率结算。暂停保留不足一步的余量，恢复时重新取墙钟起点。
  function accrue(now: number) {
    if (!Number.isFinite(now) || now <= lastTickAt) return
    pendingMs += (now - lastTickAt) * timeScale.value
    lastTickAt = now
  }

  async function pause(): Promise<void> {
    if (state.value !== 'RUNNING' || pausing) return
    const session = generation
    accrue(performance.now())
    pausing = true
    try {
      // 同一 Worker 的 pause 排在在途批次之后，等待期间不再提交新步。
      await withTimeout(worker?.pause() ?? Promise.resolve(), WORKER_RPC_TIMEOUT, 'pause')
      if (session !== generation) return
      state.value = 'PAUSED'
      storeEventBus.emit('simulation:paused', {})
      storeEventBus.emit('simulation:state-changed', { running: false })
    } catch (err) {
      if (session !== generation) return
      // On pause failure, still set state to PAUSED to prevent runaway simulation
      state.value = 'PAUSED'
      storeEventBus.emit('simulation:state-changed', { running: false })
      throw err
    } finally {
      if (session === generation) pausing = false
    }
  }

  async function tick(now = performance.now()): Promise<SimulationFrame | null> {
    if (state.value !== 'RUNNING' || !worker || pausing) return null
    accrue(now)
    // 例如 60 Hz 的 6 帧相加可能略低于 100 ms。超过批次上限的整步留到下次。
    const steps = Math.min(MAX_STEPS_PER_BATCH, Math.floor((pendingMs + 1e-7) / SIMULATION_STEP_MS))
    if (!steps || ticking) return null
    const session = generation
    pendingMs = Math.max(0, pendingMs - steps * SIMULATION_STEP_MS)
    ticking = true
    try {
      const frame = await withTimeout(worker.tick(SIMULATION_STEP_MS / 1000, steps), WORKER_RPC_TIMEOUT, 'tick')
      if (session !== generation || state.value !== 'RUNNING') return null
      if (frame.vehicleData && vehicleView) {
        vehicleView.set(frame.vehicleData)
        vehicleView.fill(0, frame.vehicleData.length)
      }
      flights.value = mergeFlights(flights.value, frame.flights)
      signals.value = new Map(frame.signals.map(s => [s.nodeId,s]))
      currentTime.value = frame.time
      vehicleCount.value = frame.vehicleCount
      stats.value = frame.stats
      if (frame.laneMetrics.length > 0) {
        laneMetrics.value = frame.laneMetrics
        storeEventBus.emit('simulation:metrics-updated', { laneMetrics: frame.laneMetrics })
      }
      storeEventBus.emit('simulation:frame-updated', { frameData: frame })
      return frame
    } catch (err) {
      if (session !== generation) return null
      // On tick failure, pause the simulation to prevent cascading errors
      state.value = 'PAUSED'
      storeEventBus.emit('simulation:state-changed', { running: false })
      throw err
    } finally {
      if (session === generation) ticking = false
    }
  }

  async function stop(): Promise<void> {
    const session = ++generation
    clearPlayback()
    try {
      await withTimeout(worker?.reset() ?? Promise.resolve(), WORKER_RPC_TIMEOUT, 'reset')
    } catch {
      // Swallow stop errors — we're resetting anyway
    }
    if (session !== generation) return
    storeEventBus.emit('simulation:stopped', {})
    storeEventBus.emit('simulation:state-changed', { running: false })
  }

  function setVehicleCount(n: number): void {
    vehicleCount.value = n
  }

  function setTimeScale(s: number): void {
    if (!Number.isFinite(s)) return
    if (state.value === 'RUNNING' && !pausing) accrue(performance.now())
    timeScale.value = Math.max(0.1, Math.min(10, s))
  }

  function setSimulatedDuration(d: number): void {
    simulatedDuration.value = d
  }

  function setODMatrix(matrix: ODMatrix): void {
    odMatrix.value = matrix
    storeEventBus.emit('simulation:od-matrix-changed', {})
  }

  function setVehicleMix(mix: VehicleMixConfig): void {
    vehicleMix.value = mix
    storeEventBus.emit('simulation:vehicle-mix-changed', {})
  }

  function addODPair(): void {
    odMatrix.value = {
      pairs: [...odMatrix.value.pairs, { fromNodeId: '', toNodeId: '', volumePerHour: defaultFlow.value }],
    }
  }

  function updateODPair(index: number, patch: Partial<ODMatrix['pairs'][number]>): void {
    odMatrix.value = {
      pairs: odMatrix.value.pairs.map((pair, i) => (i === index ? { ...pair, ...patch } : pair)),
    }
  }

  function removeODPair(index: number): void {
    odMatrix.value = {
      pairs: odMatrix.value.pairs.filter((_, i) => i !== index),
    }
  }

  function setIDMParams(p: Partial<IDMParams>): void {
    idmParams.value = { ...idmParams.value, ...p }
  }

  function setMOBILParams(p: Partial<MOBILParams>): void {
    mobilParams.value = { ...mobilParams.value, ...p }
  }

  function updateStats(s: Partial<SimulationStats>): void {
    stats.value = { ...stats.value, ...s }
  }

  function reset(): void {
    generation++
    clearPlayback()
  }

  function clearPlayback(): void {
    // 未返回的旧批次仍可写共享内存。换一块缓冲，避免它覆盖清空后的场景。
    if (ticking && sharedBufferSupported) initSharedBuffer()
    ticking = false
    pausing = false
    pendingMs = 0
    initializedInput = null
    state.value = 'IDLE'
    currentTime.value = 0
    vehicleCount.value = 0
    flights.value = new Map()
    signals.value = new Map()
    laneMetrics.value = []
    stats.value = {
      totalVehicles: 0,
      completedVehicles: 0,
      unserved: {},
      ...emptyWindow(),
    }
    if (vehicleView) vehicleView.fill(0)
  }

  return {
    state, currentTime, simulatedDuration, timeScale, vehicleCount, flights,
    odMatrix, idmParams, mobilParams, vehicleMix, stats, signals, laneMetrics, lastLaneMetrics,
    isRunning, progress,
    initSharedBuffer, getSharedBuffer, getVehicleView,
    start, pause, tick, stop, matchesInput, trajectory, options, restoreOptions, defaultFlow, runtime,
    /** @alias start — per design doc naming */
    startSimulation: start,
    /** @alias pause — per design doc naming */
    pauseSimulation: pause,
    setState, setVehicleCount, setTimeScale, setSimulatedDuration,
    setODMatrix, setVehicleMix, addODPair, updateODPair, removeODPair,
    setIDMParams, setMOBILParams, updateStats, reset,
  }
})
