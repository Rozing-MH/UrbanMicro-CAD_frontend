import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { LOSGrade, EvaluationResult, HeatmapConfig, SegmentMetric, FlightLine, FlightLineFilter } from '@/types/evaluation'
import { DEFAULT_HEATMAP_STOPS, delayToLOS } from '@/types/evaluation'
import type { LaneMetricSnapshot } from '@/types/simulation'
import { computeEvaluation, type BridgeContext } from '@/services/evaluationBridge'
import { storeEventBus } from '@/stores/storeEventBus'
import { exportAllCsv } from '@/services/csvExport'
// Lazy accessor — imported here but only called inside actions to avoid
// tight module-level coupling. Pinia factory functions are safe to import;
// they only create the store instance when invoked.
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'

export type EvalMode = 'NONE' | 'LOS' | 'SPEED' | 'DENSITY' | 'DELAY'

export const useEvaluationStore = defineStore('evaluation', () => {
  const evalMode = ref<EvalMode>('NONE')
  const results = ref<Map<string, EvaluationResult>>(new Map())
  const segmentMetrics = ref<Map<string, SegmentMetric>>(new Map())
  /** Raw per-lane metrics from simulation (laneId → LaneMetricSnapshot) */
  const laneMetricsMap = ref<Map<string, LaneMetricSnapshot>>(new Map())
  const heatmapConfig = ref<HeatmapConfig>({
    mode: 'OFF',
    colorStops: DEFAULT_HEATMAP_STOPS,
    minValue: 0,
    maxValue: 80,
  })
  const reportId = ref<string | null>(null)
  const isComputing = ref(false)

  // ---- Flight line state ----
  const flightLineVisible = ref(false)
  const flightLineFilter = ref<FlightLineFilter>({
    selectedSegmentId: null,
    selectedNodeId: null,
    vehicleTypeFilter: [],
    enabled: false,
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

  function setEvalMode(mode: EvalMode): void {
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

  function setHeatmapConfig(config: Partial<HeatmapConfig>): void {
    heatmapConfig.value = { ...heatmapConfig.value, ...config }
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
    results.value.clear()
    segmentMetrics.value.clear()
    laneMetricsMap.value = new Map()
    evalMode.value = 'NONE'
    flightLineVisible.value = false
    reportId.value = null
    isComputing.value = false
  }

  function toggleFlightLines(): void {
    flightLineVisible.value = !flightLineVisible.value
  }

  function setFlightLineFilter(patch: Partial<FlightLineFilter>): void {
    flightLineFilter.value = { ...flightLineFilter.value, ...patch }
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

  /**
   * Export all evaluation data as CSV files (local generation, no backend).
   * Per design doc FR6.5: EvaluationStore.exportCSV()
   */
  function exportCSV(): void {
    exportAllCsv({
      segmentMetrics: segmentMetrics.value,
      laneMetrics: laneMetricsMap.value,
      intersectionResults: results.value,
    })
  }

  /**
   * Generate a report via backend API.
   * Per design doc: EvaluationStore.generateReport()
   */
  async function generateReport(projectId: string): Promise<string | null> {
    isComputing.value = true
    try {
      const { reportApi } = await import('@/api/reportApi')
      const summary = await reportApi.generate(projectId, {
        segmentMetrics: Object.fromEntries(segmentMetrics.value),
        intersectionResults: Object.fromEntries(results.value),
      })
      reportId.value = summary.id
      storeEventBus.emit('evaluation:report-generated', { reportId: summary.id })
      return summary.id
    } catch {
      return null
    } finally {
      isComputing.value = false
    }
  }

  /**
   * Export evaluation report as PDF via backend API.
   * Per design doc: EvaluationStore.exportPDF()
   */
  async function exportPDF(projectId: string): Promise<Blob | null> {
    try {
      const { reportApi } = await import('@/api/reportApi')
      return await reportApi.exportReport(projectId, 'PDF', {
        segmentMetrics: Object.fromEntries(segmentMetrics.value),
        intersectionResults: Object.fromEntries(results.value),
      })
    } catch {
      return null
    }
  }

  return {
    evalMode, results, segmentMetrics, laneMetricsMap, heatmapConfig, reportId, isComputing,
    flightLineVisible, flightLineFilter,
    networkLOS, worstIntersectionId,
    setEvalMode, setResult, setSegmentMetric, bulkSetMetrics,
    setHeatmapConfig, setReportId, setComputing, clear,
    toggleFlightLines, setFlightLineFilter,
    updateFromSimulation, exportCSV, generateReport, exportPDF,
  }
})
