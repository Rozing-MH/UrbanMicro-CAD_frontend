import * as THREE from 'three'
import type { RoadSection } from '@/services/roadElevation'
import { cutAt } from '@/services/roadElevation'
import { distance, projectOnPolyline } from '@/services/polylineGeometry'
import type { RoadSegment } from '@/types/road-network'
import { laneLayout } from './roadProfiles'

interface Band {
  name: string
  color: number
  lo: number
  hi: number
  base: number
  top: number
  // 相邻路缘与人行道省去内部接触面。
  open?: 'lo' | 'hi'
}

const medians = {
  GRASS: [0x73a356, .15], BARRIER: [0xd5d8d7, .8],
  CONCRETE: [0xbabbbc, .22], PAINTED: [0xe1c577, .012],
}

export const DECK_DEPTH = .55

// 例外模式也可承载跨层匝道。仅派生可见结构，不改道路高程或连通性。
export function hasDeck({mode,startZ,endZ}: RoadSegment['elevation']) {
  return mode === 'BRIDGE' || (mode === 'ANARCHY' && Math.max(startZ,endZ) > DECK_DEPTH)
}

export function sectionBands({profile, elevation}: RoadSegment): Band[] {
  const bands: Band[] = []
  const {start, end, medianCenter, medianWidth} = laneLayout(profile)
  const half = profile.totalWidth / 2
  const curb = profile.sidewalk?.hasCurb ?? true
  for (const side of [-1, 1]) {
    const edge = side < 0 ? start : end
    // 旧快照的记录总宽可能小于断面各项之和，保持原路面外边界。
    const width = half - edge * side
    if (width <= 0) continue
    const lip = curb ? Math.min(.18, width/2) : 0
    const seam = edge + side * lip
    if (lip) bands.push({
      name:'curb', color:0xe3ded1, lo:Math.min(edge,seam), hi:Math.max(edge,seam),
      base:0, top:.15, open:side < 0 ? 'lo' : 'hi',
    })
    bands.push({
      name:'sidewalk', color:0xb2b4b4, lo:side < 0 ? -half : seam, hi:side < 0 ? seam : half,
      base:0, top:curb ? .15 : .012, open:lip ? (side < 0 ? 'hi' : 'lo') : undefined,
    })
  }
  if (medianWidth && profile.median.type !== 'NONE') {
    const hi = medianCenter + medianWidth / 2
    const [color, top] = medians[profile.median.type] ?? medians.CONCRETE
    bands.push({name:'median:'+profile.median.type, color, lo:hi-medianWidth, hi, base:0, top})
  }
  if (hasDeck(elevation)) {
    bands.push({name:'deck', color:0x8e939b, lo:-half, hi:half, base:-DECK_DEPTH, top:0})
  }
  const tunnel = elevation.mode === 'TUNNEL'
  if (tunnel || hasDeck(elevation)) {
    for (const side of [-1,1]) {
      const outer = side * (half + .24)
      bands.push({
        name:tunnel ? 'lining' : 'parapet', color:tunnel ? 0x7c919e : 0xd5d8dc,
        lo:side < 0 ? outer : half, hi:side < 0 ? -half : outer, base:0, top:tunnel ? 4.5 : .85,
      })
    }
  }
  return bands
}

/** 与路面共用断面采样及切口，平面、侧壁和端盖各用独立顶点，保留硬边法线。 */
export function sweepBand(sections: RoadSection[], band: Band, entry?:Band): THREE.BufferGeometry {
  const {base,name} = band
  const positions: number[] = [], indices: number[] = []
  const quad = (...points: number[][]) => {
    const i = positions.length/3
    for (const point of points) positions.push(...point)
    indices.push(i,i+1,i+2, i,i+2,i+3)
  }
  const rings = sections.map(s => {
    let {lo,hi,top}=band
    if (entry) {
      const t=s.arc/sections.at(-1)!.arc, u=1-t*t*(3-2*t)
      lo+=(entry.lo-lo)*u
      hi+=(entry.hi-hi)*u
      top+=(entry.top-top)*u
    }
    const height = name === 'lining' ? Math.min(top, Math.max(.2, -s.z-.1)) : top
    const point = (d: number, h: number) => [s.x+s.nx*d, s.z+h, s.y+s.ny*d]
    return [point(lo,base),point(lo,height),point(hi,height),point(hi,base)]
  })
  const ends = rings[rings.length-1]
  quad(...rings[0].slice().reverse())
  quad(...ends)
  for (let i=1; i<rings.length; i++) {
    const a = rings[i-1], b = rings[i]
    if (name !== 'deck') quad(a[2], b[2], b[1], a[1])
    if (name === 'deck') quad(a[0], b[0], b[3], a[3])
    if (band.open !== 'lo') quad(a[1], b[1], b[0], a[0])
    if (band.open !== 'hi') quad(a[3], b[3], b[2], a[2])
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions,3))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

// 桥下直线辅路的宽绿化带可容纳桥墩。保留两米侧向余量，避开路口和横穿道路。
function inMedian(s: RoadSection, road: RoadSegment, offset: number) {
  if (road.elevation?.mode!=='GROUND' || road.elevation.startZ!==0 || road.elevation.endZ!==0 ||
    road.profile?.median?.type!=='GRASS' || road.centerLine.length!==2) return false
  const [a,b] = road.centerLine
  const margin = road.profile.totalWidth/2+3+2
  if (distance(s,a)<margin || distance(s,b)<margin ||
    Math.abs((b.x-a.x)*s.nx+(b.y-a.y)*s.ny)>1e-5) return false
  const {medianCenter,medianWidth} = laneLayout(road.profile)
  return offset+Math.abs(medianCenter)+2<=medianWidth/2
}

/** 桥墩落在地面至梁底之间。保守避开其他道路的投影。 */
export function pierStations(
  seg: RoadSegment, sections: RoadSection[], roads: Map<string, RoadSegment>, spacing: number,
): RoadSection[] {
  const length = sections[sections.length-1].arc
  if (!hasDeck(seg.elevation) || length < 8 || !(spacing >= 5)) return []
  const count = Math.ceil(length/spacing)
  const stations: RoadSection[] = []
  const span = length/count
  const medians = Array.from(roads.values()).filter(other=>other.profile?.median?.type==='GRASS' && other.profile.median.width>=4)
  const offsets = [0,.1,-.1,.2,-.2,.3,-.3]
  function clear(s: RoadSection) {
    if (s.z < DECK_DEPTH+1) return false
    for (const other of roads.values()) {
      if (other.id === seg.id) continue
      const foot = projectOnPolyline(s, other.centerLine)
      if (!foot) continue
      const offset = distance(s,foot)
      if (offset < (other.profile?.totalWidth ?? 8)/2+2 && !inMedian(s,other,offset)) return false
    }
    return true
  }
  for (let i=0; i<count; i++) {
    const center = span*(i+.5)
    const station = cutAt(sections,center)
    if (station.z < DECK_DEPTH+1) continue
    // 宽主线可能正好压住整条短匝道的所有等距候选点。沿本跨前后搜索，仍逐点验净空。
    const alongMedian = medians.some(other=>{
      const foot = projectOnPolyline(station,other.centerLine)
      return foot && distance(foot,station)<2
    })
    for (const offset of offsets) {
      if (offset && seg.elevation.startZ===seg.elevation.endZ && !alongMedian) break
      const candidate = offset ? cutAt(sections,center+span*offset) : station
      if (!clear(candidate)) continue
      stations.push(candidate)
      break
    }
  }
  return stations
}
