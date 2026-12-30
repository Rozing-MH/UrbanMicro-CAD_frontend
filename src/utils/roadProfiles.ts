import type { CrossSectionProfile, RoadSegment, TurnDirection } from '@/types/road-network'
import { pointAtArc, polylineLength } from '@/services/polylineGeometry'

export const DEFAULT_PROFILE: CrossSectionProfile = {
  id: 'default-2lane',
  name: '默认双车道',
  lanes: [
    { id: 'l1', width: 3.5, type: 'CAR', direction: 'FORWARD' },
    { id: 'l2', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
  ],
  median: { width: 0, type: 'NONE' },
  sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
  totalWidth: 10,
}

export type MainLaneCount = 2 | 4 | 6

export function mainRoadProfile(count: MainLaneCount): CrossSectionProfile {
  const profile: CrossSectionProfile = {
    id: 'main-' + count + 'lane', name: '双向' + count + '车道 · 普通干道',
    lanes: Array.from({length:count},(_,i)=>({
      id:'l'+(i+1), width:3.5, type:'CAR', direction:i<count/2 ? 'FORWARD' : 'BACKWARD',
    })),
    median:{width:2,type:'CONCRETE'},
    sidewalk:{leftWidth:2,rightWidth:2,hasCurb:true},
    totalWidth:0,
  }
  profile.totalWidth = sectionWidth(profile)
  return profile
}

export function isRampProfile(profile?:CrossSectionProfile) {
  return profile?.id==='ramp-1lane' || profile?.id==='ramp-2lane'
}

// 与立交样例的匝道一致，沿绘制方向单行，不附带人行道或中央分隔带。
export function rampProfile(count: 1 | 2): CrossSectionProfile {
  const profile: CrossSectionProfile = {
    id:'ramp-' + count + 'lane', name:count===1 ? '单车道匝道' : '双车道匝道',
    lanes:Array.from({length:count},(_,i)=>({id:'l'+(i+1),width:3.5,type:'CAR',direction:'FORWARD'})),
    median:{width:0,type:'NONE'},
    sidewalk:{leftWidth:0,rightWidth:0,hasCurb:false},
    totalWidth:0,
  }
  profile.totalWidth = sectionWidth(profile)
  return profile
}

// 旧工程只存了进口 ID。按当时的进口编号恢复分道，避免套用后来调整的模板。
function legacyApproach(id:string) {
  const match = /^approach-(\d+)-(\d+)-(start|end)$/.exec(id)
  if (!match) return
  const count = Number(match[1]), out = Number(match[2])
  if (!['2-1','3-2','4-2','4-3','5-3','6-3'].includes(count+'-'+out)) return
  const turns:TurnDirection[][] = Array.from({length:count},(_,i) =>
    i < (count >= 5 ? 2 : 1) ? ['LEFT'] :
    i < count-1 ? ['STRAIGHT'] :
    (count===4 && out===2) || count===6 ? ['RIGHT'] : ['STRAIGHT','RIGHT'])
  return {atStart:match[3]==='start',turns}
}

export function approachPlan(profile: CrossSectionProfile) {
  const plan = profile.approach ?? legacyApproach(profile.id)
  if (!plan) return
  const forward = plan.atStart ? profile.lanes.length-plan.turns.length : plan.turns.length
  if (forward>0 && forward<profile.lanes.length && profile.lanes.every((lane,i)=>
    lane.direction===(i<forward?'FORWARD':'BACKWARD') && lane.type==='CAR')) {
    return {...plan,profile}
  }
}

export function sectionWidth({ lanes, median, sidewalk }: CrossSectionProfile): number {
  const width = lanes.reduce((sum, l) => sum + l.width, 0)
    + (median.type === 'NONE' ? 0 : median.width) + sidewalk.leftWidth + sidewalk.rightWidth
  return Number(width.toFixed(6))
}

/** 俯视 +Y 向下，正法向为行车右侧。旧断面正向在前时镜像车道，保留 ID 和左右人行道。 */
export function laneLayout({ lanes, median, sidewalk }: CrossSectionProfile) {
  const split = lanes.findIndex((lane, i) => i > 0 && lanes[i - 1].direction !== lane.direction)
  const medianIndex = median?.type === 'NONE' || !median?.width ? -1
    : split > 0 ? split : Math.floor(lanes.length / 2)
  const medianWidth = medianIndex > 0 ? median.width : 0
  const width = lanes.reduce((sum, l) => sum + l.width, 0) + medianWidth
  const start = ((sidewalk?.leftWidth ?? 0) - (sidewalk?.rightWidth ?? 0) - width) / 2
  let cursor = start
  const centers = lanes.map((lane, i) => {
    if (i === medianIndex) cursor += medianWidth
    cursor += lane.width
    return cursor - lane.width / 2
  })
  const order = split > 0 && lanes[0].direction === 'FORWARD' && lanes[split].direction === 'BACKWARD' ? -1 : 1
  if (order < 0) centers.forEach((c,i) => { centers[i] = start + cursor - c })
  const medianCenter = medianWidth ? centers[medianIndex] - order*(lanes[medianIndex].width + medianWidth)/2 : 0
  return { start, end: cursor, centers, medianIndex, medianWidth, medianCenter, order }
}

/** 连接器工具与断面迁移共用沿中心线半程的车道锚点。 */
export function laneAnchors({ centerLine, profile }: RoadSegment) {
  const mid = polylineLength(centerLine) / 2
  const p = pointAtArc(centerLine, mid)
  const a = pointAtArc(centerLine, mid - 0.01)
  const b = pointAtArc(centerLine, mid + 0.01)
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
  return laneLayout(profile).centers.map(offset => ({
    x: p.x - (b.y - a.y) / len * offset,
    y: p.y + (b.x - a.x) / len * offset,
  }))
}

const profileRegistry = new Map<string, CrossSectionProfile>()

export function replaceCrossSectionProfiles(profiles: CrossSectionProfile[]): void {
  profileRegistry.clear()
  registerCrossSectionProfiles(profiles)
}

export function registerCrossSectionProfiles(profiles: CrossSectionProfile[]): void {
  for (const profile of profiles) {
    profileRegistry.set(profile.id, profile)
  }
}

export function getProfileById(id: string | null | undefined): CrossSectionProfile {
  return profileRegistry.get(id || DEFAULT_PROFILE.id) ?? profileRegistry.get(DEFAULT_PROFILE.id) ?? DEFAULT_PROFILE
}

