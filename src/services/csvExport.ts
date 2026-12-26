import { METRIC_WINDOW_SECONDS, type LaneMetricSnapshot, type TrajectorySample } from '@/types/simulation'
import type { SegmentMetric, EvaluationResult } from '@/types/evaluation'

export interface ReportWindow {
  projectId: string
  projectVersion: number | null
  windowEnd: number
}

export interface ReportMetrics {
  segmentMetrics: SegmentMetric[]
  laneMetrics: LaneMetricSnapshot[]
  intersectionLos: EvaluationResult[]
}

export function escapeCsv(value: unknown): string {
  let str = String(value ?? '')
  if (typeof value === 'string' && /^\s*[=+@-]/.test(str)) str = "'" + str
  return /[,"\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str
}

export function toCsvRow(values: unknown[]): string {
  return values.map(escapeCsv).join(',')
}

function csv(context: ReportWindow, header: string[], rows: unknown[][]) {
  const { projectId, projectVersion, windowEnd } = context
  const prefix = [projectId, projectVersion ?? '本地', windowEnd - METRIC_WINDOW_SECONDS, windowEnd]
  const lines = [toCsvRow(['工程 ID','工程版本','窗起点 (s)','窗终点 (s)', ...header])]
  for (const row of rows) lines.push(toCsvRow([...prefix, ...row]))
  return new Blob(['\uFEFF',lines.join('\r\n')], {type: 'text/csv;charset=utf-8'})
}

export function trajectoryCsv(context: ReportWindow, samples: TrajectorySample[]) {
  return csv(context, ['时刻 (s)','车辆 ID','车型','车道 ID','路段 ID','方向','车头 X (m)','车头 Y (m)',
    '高程 (m)','速度 (m/s)','状态'], samples.map(p => [p.time,p.id,p.type,p.laneId,p.segmentId,
    p.reverse ? '反向' : '正向',p.x,p.y,p.z,p.speed,p.arrived ? '到达' : '在途']))
}

export function metricsCsv(context: ReportWindow, data: ReportMetrics) {
  const rows: unknown[][] = []
  for (const s of data.segmentMetrics) rows.push(['路段',s.segmentId,s.avgSpeed,s.volume,null,s.density,
    s.delay,s.los,s.volumeCapacity,s.peakLaneRatio,null,null,null,null,null])
  for (const l of data.laneMetrics) rows.push(['车道',l.laneId,l.avgSpeed,l.throughput,l.pcuPerHour,l.density,
    l.avgDelay,null,l.congestionRatio,null,l.maxQueueLen,l.currentQueueLen,l.vehicleCount,l.vehicleSeconds,null])
  for (const n of data.intersectionLos) rows.push(['路口',n.nodeId,null,n.throughput,null,null,
    n.averageDelay,n.grade,null,null,null,n.queueLength,null,null,n.sampleCount])
  return csv(context, ['对象','ID','速度 (m/s)','流量 (辆/h)','折算流量 (pcu/h)','密度 (辆/km)',
    '信控延误 (秒/车)','LOS','流容比','单道最高流容比','峰值队列 (辆)','窗末队列 (辆)',
    '窗末在途 (辆)','车秒','信控样本 (车次)'], rows)
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  try { a.click() } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
