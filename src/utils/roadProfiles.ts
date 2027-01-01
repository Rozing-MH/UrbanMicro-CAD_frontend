import type { CrossSectionProfile, RoadSegment } from '@/types/road-network'
import { pointAtArc, polylineLength } from '@/services/polylineGeometry'

export let DEFAULT_PROFILE: CrossSectionProfile
export type MainLaneCount = 2 | 4 | 6

export function isRampProfile(profile?:CrossSectionProfile) {
  return profile?.ramp===true
}

export function validFurniture(value:unknown) {
  return value===undefined || value==='NONE' || value==='VIADUCT'
}

export function validSectionCapabilities(p:CrossSectionProfile) {
  if (!validFurniture(p.furniture) || (p.ramp!==undefined && typeof p.ramp!=='boolean')) return false
  const guides=p.junctionGuides
  if (guides===undefined) return true
  if (typeof guides?.atStart!=='boolean' || !Array.isArray(guides.dividers)) return false
  const incoming=guides.atStart?'BACKWARD':'FORWARD'
  const count=p.lanes.filter((lane,i)=>lane.direction===incoming && p.lanes[i+1]?.direction===incoming).length
  return guides.dividers.every((n,i,all)=>Number.isInteger(n) && n>=0 && n<count && (!i || n>all[i-1]))
}

export function mainRoadProfile(count: MainLaneCount) {
  return copySystemProfile('main-'+count+'lane')
}

export function rampProfile(count: 1 | 2) {
  return copySystemProfile('ramp-'+count+'lane')
}

function copySystemProfile(id:string) {
  const p = profileRegistry.get(id)
  if (!p) throw new Error('缺少系统横断面 '+id)
  return structuredClone(p)
}

export function approachPlan(profile: CrossSectionProfile) {
  const plan = profile.approach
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

let system:CrossSectionProfile[] = []

export function installSystemProfiles(profiles:CrossSectionProfile[]) {
  replaceCrossSectionProfiles(profiles)
  system = profiles
}

export function systemProfiles() {
  return system.slice()
}

const profileRegistry = new Map<string, CrossSectionProfile>()

export function replaceCrossSectionProfiles(profiles: CrossSectionProfile[]): void {
  const base = profiles.find(p=>p.id==='default-2lane')
  if (!base) throw new Error('系统库缺少默认双车道，请检查数据库迁移')
  DEFAULT_PROFILE = base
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

