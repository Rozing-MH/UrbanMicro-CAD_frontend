import type { ElevationMode } from '@/types/road-network'

export interface RoadEditing {
  minSegmentLength: number
  maxJunctionArms: number
  groundMaxOffset: number
  bridgeMinClearance: number
  tunnelMinCover: number
  costPerLaneMeter: number
  slopeLimits: Record<Exclude<ElevationMode, 'ANARCHY'>, number>
}

// 仅兼容未提供 roadEditing 的旧目录。工具参数不参与工程反序列化和写入校验。
const legacy: RoadEditing = {
  minSegmentLength: 5, maxJunctionArms: 6,
  groundMaxOffset: 1.5, bridgeMinClearance: 4.5, tunnelMinCover: 2,
  costPerLaneMeter: 1200, slopeLimits: { GROUND: 5, BRIDGE: 8, TUNNEL: 6 },
}

export let roadEditing = legacy

export function readRoadEditing(input: RoadEditing = legacy): RoadEditing {
  const limits = input?.slopeLimits
  if (!input || !limits || ![input.minSegmentLength, input.bridgeMinClearance, input.tunnelMinCover,
    limits.GROUND, limits.BRIDGE, limits.TUNNEL].every(n => Number.isFinite(n) && n > 0)
    || ![input.groundMaxOffset, input.costPerLaneMeter].every(n => Number.isFinite(n) && n >= 0)
    || input.minSegmentLength < 1 || !Number.isInteger(input.maxJunctionArms)
    || input.maxJunctionArms < 3 || input.maxJunctionArms > 6) {
    throw new Error('道路编辑预设无效，请检查数据库升级')
  }
  return Object.freeze({ ...input, slopeLimits: Object.freeze({ ...limits }) })
}

export function installRoadEditing(settings: RoadEditing) {
  roadEditing = settings
}

export function slopeLimit(mode: ElevationMode, settings = roadEditing) {
  return mode === 'ANARCHY' ? Infinity : settings.slopeLimits[mode]
}

export function shortPieceMessage() {
  return `距路口过近，打断后每段至少需要 ${roadEditing.minSegmentLength}m`
}

export function junctionLimitMessage() {
  return `路口过于复杂，单个节点最多连接 ${roadEditing.maxJunctionArms} 条路段`
}
