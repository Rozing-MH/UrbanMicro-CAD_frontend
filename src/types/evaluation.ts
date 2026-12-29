export type LOSGrade = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'

export interface IntersectionLOS {
  nodeId: string
  averageDelay: number
  grade: LOSGrade
  approachDelays: { fromSegmentId: string; delay: number }[]
}

export const LOS_THRESHOLDS: { grade: LOSGrade; max: number }[] = [
  { grade: 'A', max: 10 },
  { grade: 'B', max: 20 },
  { grade: 'C', max: 35 },
  { grade: 'D', max: 55 },
  { grade: 'E', max: 80 },
  { grade: 'F', max: Infinity },
]

export function delayToLOS(delay: number): LOSGrade {
  for (const { grade, max } of LOS_THRESHOLDS) {
    if (delay <= max) return grade
  }
  return 'F'
}

export type HeatmapMode = 'NONE' | 'LIVE' | 'VOLUME' | 'SPEED' | 'CONGESTION' | 'DELAY' | 'LOS'

export const LOS_COLORS: Record<LOSGrade, string> = {
  A: '#2ecc71', B: '#58c177', C: '#f1c40f',
  D: '#e67e22', E: '#e74c3c', F: '#c0392b',
}

export interface SegmentMetric {
  segmentId: string
  avgSpeed: number | null
  density: number
  volume: number
  volumeCapacity: number
  peakLaneRatio: number
  delay: number | null
  los: LOSGrade | null
  updatedAt: number
}

export interface EvaluationResult {
  nodeId: string
  sampleCount: number
  averageDelay: number
  grade: LOSGrade
  throughput: number
  queueLength: number
  approachDelays: { fromSegmentId: string; delay: number }[]
  updatedAt: number
}

export interface ReportExportRequest {
  projectId: string
  format: 'CSV' | 'PDF'
  includeHeatmapSnapshot: boolean
  includeLOSTable: boolean
  includeVehicleTrajectories: boolean
}
