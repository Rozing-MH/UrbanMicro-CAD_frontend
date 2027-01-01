import type { CrossSectionProfile, ElevationMode, ElevationProfile, Point2D } from '@/types/road-network'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { isRampProfile } from '@/utils/roadProfiles'
import { smallestJunctionAngle } from '@/services/snapService'
import { junctionLimitMessage, roadEditing } from '@/services/roadEditing'
import { planSegmentNode, straightJunctionPreview } from '@/services/topologyHealingService'
import {
  estimateRoadCost, headingDegrees, inspectDrawPath, overlapsRoad, SNAP_KIND_LABEL, type DrawSnapTarget,
} from '@/services/drawingInteractionService'

export const modeLabel: Record<ElevationMode, string> = { GROUND: '地面', BRIDGE: '高架', TUNNEL: '隧道', ANARCHY: '例外' }

export interface DrawHudState {
  snapLabel: string
  metrics: string
  reason: string | null
  invalid: boolean
}

export function useDrawFeedback() {
  const roadStore = useRoadNetworkStore()

  /** 解析 SEGMENT 吸附目标的打断计划（纯查询）；失败时返回提示文案 */
  function resolveSegmentPlacement(
    target: DrawSnapTarget,
  ): { plan: NonNullable<ReturnType<typeof planSegmentNode>> } | { error: string } {
    const seg = target.segmentId ? roadStore.getSegment(target.segmentId) : undefined
    if (!seg) return { error: '该路段已变化，请重新选择' }
    const plan = planSegmentNode(seg, target.point)
    if (!plan || Math.min(plan.arc, plan.length - plan.arc) < roadEditing.minSegmentLength - 1e-6) {
      return { error: `距路口过近，接入后两侧各需 ≥ ${roadEditing.minSegmentLength}m` }
    }
    return { plan }
  }

  function junctionFull(target: DrawSnapTarget): boolean {
    return !!target.nodeId && (roadStore.getNode(target.nodeId)?.connectedSegmentIds.length ?? 0) >= roadEditing.maxJunctionArms
  }

  /** 统计当前预览的 HUD 数据（长度 / 角度 / 坡度 / 成本 / 无效原因） */
  function buildDrawHud(target: DrawSnapTarget, profile: CrossSectionProfile, centerLine: Point2D[], elevation: ElevationProfile,
    pendingStart: DrawSnapTarget | null, pendingAngles: readonly number[]): DrawHudState {
    const ctx = roadStore.drawingContext
    const hud: DrawHudState = {
      snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
      metrics: '',
      reason: null,
      invalid: false,
    }
    if (ctx.state === 'IDLE' || !ctx.startPoint) return hud
    const { length, slope, limit, reason } = inspectDrawPath(centerLine, elevation)
    const { startZ, endZ, mode } = elevation
    const cost = estimateRoadCost(length, profile)
    const relativeHeight = endZ - startZ
    const heading = headingDegrees(ctx.startPoint, centerLine[1])
    const angle = length > 0 ? smallestJunctionAngle(heading, pendingAngles) : null
    const parts = [
      `${length.toFixed(1)}m`,
      `宽 ${profile.totalWidth}m`,
      `方向 ${heading.toFixed(0)}°`,
      ...(angle === null ? [] : [`最小夹角 ${angle.toFixed(0)}°`]),
      `${modeLabel[mode]} ${slope.toFixed(1)}%`,
      `估算 ¥${cost.toLocaleString()}`,
    ]
    if (mode !== 'GROUND' || endZ || relativeHeight) {
      parts.push(`终点 ${endZ.toFixed(2)}m · 高差 ${relativeHeight.toFixed(2)}m`)
    }
    hud.metrics = parts.join(' · ')
    if (reason) {
      hud.invalid = true
      hud.reason = reason
      if (isRampProfile(profile) && length >= roadEditing.minSegmentLength && slope > limit + 1e-6) {
        hud.reason += `，请将匝道延长至至少 ${Math.ceil(Math.abs(relativeHeight)*100/limit)} m 或减小高差`
      }
      return hud
    }
    if (junctionFull(target)) return { ...hud, invalid: true, reason: junctionLimitMessage() }
    const path = { centerLine, elevation }
    if (overlapsRoad(path, roadStore.segments.values())) {
      return { ...hud, invalid: true, reason: '与已有道路重叠，请换个方向' }
    }
    if (ctx.mode === 'STRAIGHT') {
      const { warning, minGap } = straightJunctionPreview(path, roadStore)
      if (warning) return { ...hud, invalid: true, reason: warning }
      if (minGap !== undefined) {
        hud.metrics += ` · 跨层不连通，最小高差 ${minGap.toFixed(2)}m`
        if (minGap < roadEditing.bridgeMinClearance) hud.metrics += '，请核对净空'
      }
    }
    if (target.kind === 'SEGMENT') {
      const placement = resolveSegmentPlacement(target)
      if ('error' in placement) {
        hud.invalid = true
        hud.reason = placement.error
      }
    }
    if (!hud.invalid && pendingStart?.kind === 'SEGMENT') {
      const startPlacement = resolveSegmentPlacement(pendingStart)
      if ('error' in startPlacement) {
        hud.invalid = true
        hud.reason = `起点不可用：${startPlacement.error}`
      }
    }
    return hud
  }

  return { resolveSegmentPlacement, junctionFull, buildDrawHud }
}
