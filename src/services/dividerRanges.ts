import type { LaneRestriction, MarkingRange } from '@/types/traffic-rule'
import type { LaneDirection } from '@/types/road-network'
import { APPROACH_SOLID_LENGTH, crosswalkDepth, stopEdges } from './crosswalks'

export type DividerRule = Pick<LaneRestriction,'markingType' | 'markingRanges'>
// undefined 为无信控，布尔值表示该端有信控且是否有横道。
export interface SignalEnds { start?: boolean; end?: boolean }

export function validRanges(ranges: MarkingRange[]) {
  return Array.isArray(ranges) && ranges.every((r,i) =>
    r && Number.isFinite(r.start) && Number.isFinite(r.end) &&
    r.start >= (i ? ranges[i-1].end : 0) && r.start < r.end && r.end <= 1 &&
    ['SOLID_WHITE','DASHED_WHITE','NONE'].includes(r.type))
}

function append(list: MarkingRange[], range: MarkingRange) {
  if (range.end <= range.start) return
  const last = list.at(-1)
  if (last && last.type === range.type && last.end === range.start) last.end = range.end
  else list.push({...range})
}

/** 后画覆盖先画，只切开相交区间。AUTO 删除覆盖，露出原来的自动标线。 */
export function paintRange(ranges: MarkingRange[], start: number, end: number, type: MarkingRange['type'] | 'AUTO') {
  const next: MarkingRange[] = []
  for (const r of ranges) {
    if (r.start >= start) break
    append(next,{...r,end:Math.min(start,r.end)})
  }
  if (type !== 'AUTO') append(next,{start,end,type})
  for (const r of ranges) {
    if (r.end > end) append(next,{...r,start:Math.max(end,r.start)})
  }
  return next
}

export function sliceRanges(ranges: MarkingRange[], start: number, end: number) {
  return ranges.filter(r=>r.end>start && r.start<end).map(r=>({
    type:r.type, start:Math.max(0,(r.start-start)/(end-start)), end:Math.min(1,(r.end-start)/(end-start)),
  }))
}

export function dividerBounds(length: number, direction: LaneDirection, signals: SignalEnds) {
  const a = signals.start!==undefined && direction!=='FORWARD' && stopEdges(length,signals.start)
  const b = signals.end!==undefined && direction!=='BACKWARD' && stopEdges(length,signals.end)
  return {
    lo: a ? a.far : signals.start ? crosswalkDepth(length) : 0,
    hi: length-(b ? b.far : signals.end ? crosswalkDepth(length) : 0),
    startStop: !!a, endStop: !!b,
  }
}

/** 为局部擦除保留原先露出的虚线，不能覆盖其它笔画。 */
function preserveDashes(ranges: MarkingRange[], start: number, end: number) {
  const next: MarkingRange[] = []
  let cursor = Math.max(0,start)
  for (const r of ranges) {
    append(next,{start:cursor,end:Math.min(end,r.start),type:'DASHED_WHITE'})
    append(next,r)
    cursor = Math.max(cursor,r.end)
  }
  append(next,{start:cursor,end:Math.min(1,end),type:'DASHED_WHITE'})
  return next
}

export function editDivider(ranges: MarkingRange[], start: number, end: number, type: MarkingRange['type'] | 'AUTO',
  bounds: ReturnType<typeof dividerBounds>, cut: number, length: number) {
  const first = ranges[0], last = ranges.at(-1)
  const atStart = bounds.startStop && start===0 && first?.type==='SOLID_WHITE' && first.start===0
  const atEnd = bounds.endStop && end===1 && last?.type==='SOLID_WHITE' && last.end===1
  if (type==='SOLID_WHITE') {
    // 贴停止线重画可以改短，保留不相连的实线。
    ranges = ranges.filter(r=>!(atStart && r===first || atEnd && r===last))
  } else if (type!=='AUTO') {
    // 擦到停止线后原实线不再贴边，防止自动 30 m 实线从后方补回来。
    if (atStart) ranges = preserveDashes(ranges,0,(cut+bounds.lo+APPROACH_SOLID_LENGTH)/length)
    if (atEnd) ranges = preserveDashes(ranges,(cut+bounds.hi-APPROACH_SOLID_LENGTH)/length,1)
  }
  return paintRange(ranges,start,end,type)
}

/** 渲染与仿真共用，返回以路面切口为原点的米数。贴停止线的手画实线取代该端自动长度。 */
export function dividerRuns(length: number, direction: LaneDirection, signals: SignalEnds, rule?: DividerRule,
  startCut = 0, fullLength = length) {
  const {lo,hi,startStop,endStop} = dividerBounds(length,direction,signals)
  const ranges = rule?.markingRanges ?? []
  const first = ranges[0], last = ranges.at(-1)
  const autoStart = startStop && !(first?.start===0 && first.type==='SOLID_WHITE')
  const autoEnd = endStop && !(last?.end===1 && last.type==='SOLID_WHITE')
  const from = lo + (autoStart ? APPROACH_SOLID_LENGTH : 0)
  const to = hi - (autoEnd ? APPROACH_SOLID_LENGTH : 0)
  const runs: MarkingRange[] = []
  function base(start:number, end:number) {
    if (end<=start) return
    if (rule?.markingType==='NONE' || rule?.markingType==='SOLID_WHITE') {
      append(runs,{start,end,type:rule.markingType})
    } else if (from>=to) append(runs,{start,end,type:'SOLID_WHITE'})
    else {
      append(runs,{start,end:Math.min(from,end),type:'SOLID_WHITE'})
      append(runs,{start:Math.max(from,start),end:Math.min(to,end),type:'DASHED_WHITE'})
      append(runs,{start:Math.max(to,start),end,type:'SOLID_WHITE'})
    }
  }
  let cursor = lo
  for (const r of ranges) {
    const start = Math.max(lo,r.start*fullLength-startCut), end = Math.min(hi,r.end*fullLength-startCut)
    if (start>=end) continue
    base(cursor,start)
    append(runs,{start,end,type:r.type})
    cursor = end
  }
  base(cursor,hi)
  return runs
}
