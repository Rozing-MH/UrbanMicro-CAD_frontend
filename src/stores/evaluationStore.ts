import { defineStore } from 'pinia'
import { ref, computed, shallowRef } from 'vue'
import { delayToLOS, type LOSGrade, type EvaluationResult, type HeatmapMode, type SegmentMetric } from '@/types/evaluation'
import type { LaneMetricSnapshot, VehicleType } from '@/types/simulation'
import { computeEvaluation, type BridgeContext } from '@/services/evaluationBridge'
import { storeEventBus } from '@/stores/storeEventBus'
import type { ReportMetrics } from '@/services/csvExport'
// Lazy accessor — imported here but only called inside actions to avoid
// tight module-level coupling. Pinia factory functions are safe to import;
// they only create the store instance when invoked.
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { delayReference, estimateLane, slowerLane, type LaneEstimate, type MapMetric } from '@/services/segmentDelay'

export const useEvaluationStore = defineStore('evaluation', () => {
  const evalMode = ref<HeatmapMode>('NONE')
  const results = ref<Map<string, EvaluationResult>>(new Map())
  const segmentMetrics = ref<Map<string, SegmentMetric>>(new Map())
  /** Raw per-lane metrics from simulation (laneId → LaneMetricSnapshot) */
  const laneMetricsMap = ref<Map<string, LaneMetricSnapshot>>(new Map())
  const reportId = ref<string | null>(null)
  const isComputing = ref(false)

  // ---- Flight line state ----
  const flightLineVisible = ref(false)
  const flightType = ref<VehicleType | ''>('')

  const reference = shallowRef<ReturnType<typeof delayReference> | null>(null)
  storeEventBus.on('simulation:started', input => { reference.value = delayReference(input) })
  const hasSignals = computed(() => !!reference.value?.hasSignals)
  const showRoads = ref(false)
  const estimateBySpeed = computed(() => !!reference.value && (!hasSignals.value || showRoads.value))
  function toggleDelayScope() {
    showRoads.value = !showRoads.value
  }

  // 派生展示值与原始信控统计分开，避免写入 CSV、归档和路网评级。
  const display = computed<{ segments: Map<string,MapMetric>; lanes: Map<string,LaneMetricSnapshot & { estimate?: LaneEstimate }> }>(() => {
    const base = reference.value
    if (!base || !estimateBySpeed.value) return { segments: segmentMetrics.value, lanes: laneMetricsMap.value }
    const lanes = new Map<string, LaneMetricSnapshot & { estimate?: LaneEstimate }>()
    const worst = new Map<string, LaneEstimate>()
    for (const row of laneMetricsMap.value.values()) {
      const lane = base.lanes.get(row.laneId)
      if (!lane) continue
      const estimate = estimateLane(base.lengths.get(lane.segment) ?? 0, lane.number, row)
      if (estimate) worst.set(lane.segment, slowerLane(worst.get(lane.segment), estimate))
      lanes.set(row.laneId, { ...row, estimate, avgDelay: estimate?.delay ?? null })
    }
    const segments = new Map<string, MapMetric>()
    for (const [id, metric] of segmentMetrics.value) {
      const estimate = worst.get(id)
      segments.set(id, { ...metric, estimate, delay: estimate?.delay ?? null, los: estimate?.grade ?? null })
    }
    return { segments, lanes }
  })

  const networkLOS = computed<LOSGrade | null>(() => {
    if (results.value.size === 0) return null
    let totalDelay = 0
    let count = 0
    for (const r of results.value.values()) {
      totalDelay += r.averageDelay * r.sampleCount
      count += r.sampleCount
    }
    return count > 0 ? delayToLOS(totalDelay / count) : null
  })

  const worstIntersectionId = computed<string | null>(() => {
    let worst: string | null = null
    let maxDelay = -Infinity
    for (const [id, r] of results.value.entries()) {
      if (r.averageDelay > maxDelay) {
        maxDelay = r.averageDelay
        worst = id
      }
    }
    return worst
  })

  function setEvalMode(mode: HeatmapMode): void {
    evalMode.value = mode
  }

  function setResult(nodeId: string, result: EvaluationResult): void {
    results.value.set(nodeId, result)
  }

  function setSegmentMetric(segId: string, metric: SegmentMetric): void {
    segmentMetrics.value.set(segId, metric)
  }

  function bulkSetMetrics(metrics: Array<{ id: string; metric: SegmentMetric }>): void {
    for (const { id, metric } of metrics) {
      segmentMetrics.value.set(id, metric)
    }
  }

  function setReportId(id: string | null): void {
    reportId.value = id
    if (id) storeEventBus.emit('evaluation:report-generated', { reportId: id })
  }

  function setComputing(c: boolean): void {
    isComputing.value = c
  }

  function updateFromSimulation(laneMetrics: LaneMetricSnapshot[], ctx?: BridgeContext): void {
    if (!laneMetrics.length) return
    const result = computeEvaluation(laneMetrics, ctx ?? useRoadNetworkStore())
    // 整窗替换，上一窗有通行而本窗无样本的路口也必须撤销评级。
    laneMetricsMap.value = new Map(laneMetrics.map(row => [row.laneId, row]))
    segmentMetrics.value = new Map(result.segmentMetrics.map(row => [row.id, row.metric]))
    results.value = new Map(result.intersectionResults.map(row => [row.id, row.result]))
  }

  function clear(): void {
    reference.value = null
    showRoads.value = false
    results.value.clear()
    segmentMetrics.value.clear()
    laneMetricsMap.value = new Map()
    evalMode.value = 'NONE'
    flightLineVisible.value = false
    flightType.value = ''
    reportId.value = null
    isComputing.value = false
  }

  function toggleFlightLines(): void {
    flightLineVisible.value = !flightLineVisible.value
  }

  function setFlightType(type: VehicleType | ''): void {
    flightType.value = type
  }

  function reportMetrics(): ReportMetrics {
    return {
      segmentMetrics: [...segmentMetrics.value.values()],
      laneMetrics: Array.from(laneMetricsMap.value.values(), ({ freeFlowSeconds, ...row }) => row),
      intersectionLos: [...results.value.values()],
    }
  }

  /**
   * Subscribe to simulation:metrics-updated event bus.
   * Per design doc: EvaluationStore subscribes to SimulationStore events
   * instead of being called directly from the view layer.
   */
  const onMetricsUpdated = (payload: { laneMetrics: LaneMetricSnapshot[] }): void => {
    updateFromSimulation(payload.laneMetrics)
  }
  storeEventBus.on('simulation:metrics-updated', onMetricsUpdated)

  return {
    evalMode, results, segmentMetrics, laneMetricsMap, reportId, isComputing, estimateBySpeed, display, hasSignals, toggleDelayScope,
    flightLineVisible, flightType,
    networkLOS, worstIntersectionId,
    setEvalMode, setResult, setSegmentMetric, bulkSetMetrics,
    setReportId, setComputing, clear,
    toggleFlightLines, setFlightType,
    updateFromSimulation, reportMetrics,
  }
})
