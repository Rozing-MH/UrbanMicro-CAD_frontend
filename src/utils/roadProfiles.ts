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

// 进口从中央分隔带向路缘排列。路段从路口向外画时，进口位于反向车道。
const approaches = new Map<string,{profile:CrossSectionProfile; atStart:boolean; turns:TurnDirection[][]}>()
function approach(out: number, label: string, turns: TurnDirection[][]) {
  for (const atStart of [false,true]) {
    const count = turns.length + out
    const forward = atStart ? out : turns.length
    const profile: CrossSectionProfile = {
      id:'approach-'+turns.length+'-'+out+(atStart?'-start':'-end'),
      name:'偏心 · '+turns.length+'进'+out+'出 · '+label,
      lanes:Array.from({length:count},(_,i)=>({
        id:'l'+(i+1),type:'CAR',width:3.5,direction:i<forward?'FORWARD':'BACKWARD',
      })),
      median:{width:2,type:'CONCRETE'},
      sidewalk:{leftWidth:2,rightWidth:2,hasCurb:true},totalWidth:0,
    }
    profile.totalWidth = sectionWidth(profile)
    approaches.set(profile.id,{profile,atStart,turns})
  }
}
approach(1,'左转',[['LEFT'],['STRAIGHT','RIGHT']])
approach(2,'左转',[['LEFT'],['STRAIGHT'],['STRAIGHT','RIGHT']])
approach(2,'左右专用',[['LEFT'],['STRAIGHT'],['STRAIGHT'],['RIGHT']])
approach(3,'左转',[['LEFT'],['STRAIGHT'],['STRAIGHT'],['STRAIGHT','RIGHT']])
approach(3,'双左转',[['LEFT'],['LEFT'],['STRAIGHT'],['STRAIGHT'],['STRAIGHT','RIGHT']])
approach(3,'双左单右',[['LEFT'],['LEFT'],['STRAIGHT'],['STRAIGHT'],['STRAIGHT'],['RIGHT']])

export function approachPlan(profile: CrossSectionProfile) {
  const plan = approaches.get(profile.id)
  if (plan && profile.lanes.length===plan.profile.lanes.length &&
    profile.lanes.every((lane,i)=>lane.direction===plan.profile.lanes[i].direction && lane.type==='CAR')) return plan
}

export const BUILT_IN_PROFILES: CrossSectionProfile[] = [
  DEFAULT_PROFILE,
  {
    id: 'arterial-4lane-bus',
    name: '四车道公交干道',
    lanes: [
      { id: 'l1', width: 3.5, type: 'BUS', direction: 'FORWARD' },
      { id: 'l2', width: 3.5, type: 'CAR', direction: 'FORWARD' },
      { id: 'l3', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
      { id: 'l4', width: 3.5, type: 'BUS', direction: 'BACKWARD' },
    ],
    median: { width: 1.5, type: 'GRASS' },
    sidewalk: { leftWidth: 2, rightWidth: 2, hasCurb: true },
    totalWidth: 19.5,
  },
  mainRoadProfile(4), mainRoadProfile(6),
  rampProfile(1), rampProfile(2),
  ...Array.from(approaches.values(),a=>a.profile),
]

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

const profileRegistry = new Map<string, CrossSectionProfile>(
  BUILT_IN_PROFILES.map((profile) => [profile.id, profile]),
)

export function registerCrossSectionProfiles(profiles: CrossSectionProfile[]): void {
  for (const profile of profiles) {
    profileRegistry.set(profile.id, profile)
  }
}

export function getProfileById(id: string | null | undefined): CrossSectionProfile {
  if (!id) return DEFAULT_PROFILE
  return profileRegistry.get(id) ?? DEFAULT_PROFILE
}

