import type { Lane, LaneArrow, RoadSegment } from '@/types/road-network'
import type { SegmentRules } from '@/types/traffic-rule'
import { createLanesForSegment } from '@/utils/roadGeometry'
import { laneAnchors } from '@/utils/roadProfiles'

/** 模板按方向、类型、组内顺序匹配。原位编辑还须是用户保留下来的那一条。 */
export function planSectionRules(
  source: RoadSegment, target: RoadSegment, oldLanes: Lane[], arrows: LaneArrow[],
  rules: SegmentRules, editingOriginal: boolean,
) {
  const lanes = createLanesForSegment(target)
  const remaining = new Set(lanes)
  const replacements = new Map<string, Lane>()
  const removed = new Map<string, Lane>()
  for (const old of oldLanes) {
    const match = lanes.find(l => remaining.has(l) && l.direction === old.direction && l.type === old.type &&
      (!editingOriginal || source.profile.lanes[old.index]?.id === target.profile.lanes[l.index].id))
    if (match) {
      replacements.set(old.id, match)
      remaining.delete(match)
    } else {
      removed.set(old.id, old)
    }
  }

  // 只读原 ID，一次性改写。即使两个 ID 互换也不能覆盖对方。
  const conflicts = new Map<Lane, Set<string>>()
  function migrate(id: string, kind: string): string {
    const lost = removed.get(id)
    if (lost) {
      const kinds = conflicts.get(lost) ?? new Set<string>()
      kinds.add(kind)
      conflicts.set(lost, kinds)
    }
    return replacements.get(id)?.id ?? id
  }
  const anchors = laneAnchors(target)
  for (const rule of rules.laneRestrictions) {
    const lane = replacements.get(rule.laneId)
    if (!lane || !rule.markingRanges?.length) continue
    const old = oldLanes.find(l=>l.id===rule.laneId)!
    const next = oldLanes.find(l=>l.index===old.index+1)
    if (!next || replacements.get(next.id)?.index!==lane.index+1) {
      throw new Error('断面变更会移除手绘分界线，请先恢复该标线默认值。')
    }
  }
  // 历史快照按不可变约定复用未涉及本段的规则，避免每刷一段都复制全网控制器和连接器。
  const affected = (id: string) => replacements.has(id) || removed.has(id)
  const nextArrows = arrows.map(a => ({ ...a, laneId: migrate(a.laneId, '箭头') }))
  const nextRules: SegmentRules = {
    turnRestrictions: rules.turnRestrictions,
    laneRestrictions: rules.laneRestrictions.map(r =>
      affected(r.laneId) ? { ...r, laneId: migrate(r.laneId, '车道限制') } : r),
    laneConnectors: rules.laneConnectors.map(c => {
      if (!affected(c.fromLaneId) && !affected(c.toLaneId)) return c
      const from = replacements.get(c.fromLaneId)
      const to = replacements.get(c.toLaneId)
      return {
        ...c,
        fromLaneId: migrate(c.fromLaneId, '连接器'),
        toLaneId: migrate(c.toLaneId, '连接器'),
        fromAnchor: from ? anchors[from.index] : c.fromAnchor,
        toAnchor: to ? anchors[to.index] : c.toAnchor,
      }
    }),
    trafficLights: rules.trafficLights.map(light => {
      if (!light.steps.some(step => step.greenLanes.some(affected)) &&
          !light.sensors?.some(s => affected(s.laneId))) return light
      return {
        ...light,
        steps: light.steps.map(step => ({
          ...step, greenLanes: step.greenLanes.map(id => migrate(id, '绿灯相位')),
        })),
        sensors: (light.sensors ?? []).map(s => ({ ...s, laneId: migrate(s.laneId, '传感器') })),
      }
    }),
  }
  if (conflicts.size) {
    const detail = [...conflicts].map(([lane, kinds]) =>
      `#${lane.index + 1}（${[...kinds].join('、')}）`).join('、')
    const action = lanes.length < oldLanes.length ? '降级' : '变更'
    throw new Error(`断面${action}被阻止：请先调整原车道 ${detail} 的关联规则。`)
  }
  return { lanes, arrows: nextArrows, rules: nextRules }
}
