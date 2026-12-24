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

export function sectionBands({profile, elevation}: RoadSegment): Band[] {
  const bands: Band[] = []
  const {start, end, centers, medianIndex, medianWidth} = laneLayout(profile)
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
    const hi = centers[medianIndex] - profile.lanes[medianIndex].width / 2
    const [color, top] = medians[profile.median.type] ?? medians.CONCRETE
    bands.push({name:'median:'+profile.median.type, color, lo:hi-medianWidth, hi, base:0, top})
  }
  if (elevation.mode === 'BRIDGE') {
    bands.push({name:'deck', color:0x8e939b, lo:-half, hi:half, base:-DECK_DEPTH, top:0})
  }
  const tunnel = elevation.mode === 'TUNNEL'
  if (tunnel || elevation.mode === 'BRIDGE') {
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
export function sweepBand(sections: RoadSection[], band: Band): THREE.BufferGeometry {
  const {lo,hi,base,top,name} = band
  const positions: number[] = [], indices: number[] = []
  const quad = (...points: number[][]) => {
    const i = positions.length/3
    for (const point of points) positions.push(...point)
    indices.push(i,i+1,i+2, i,i+2,i+3)
  }
  const rings = sections.map(s => {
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

/** 桥墩落在地面至梁底之间。保守避开其他道路的投影。 */
export function pierStations(
  seg: RoadSegment, sections: RoadSection[], roads: Map<string, RoadSegment>, spacing: number,
): RoadSection[] {
  const length = sections[sections.length-1].arc
  if (seg.elevation.mode !== 'BRIDGE' || length < 8 || !(spacing >= 5)) return []
  const count = Math.ceil(length/spacing)
  const stations: RoadSection[] = []
  for (let i=0; i<count; i++) {
    const s = cutAt(sections, length*(i+.5)/count)
    if (s.z < DECK_DEPTH+1) continue
    let blocked = false
    for (const other of roads.values()) {
      if (other.id === seg.id) continue
      const foot = projectOnPolyline(s, other.centerLine)
      if (foot && distance(s,foot) < (other.profile?.totalWidth ?? 8)/2 + 2) {
        blocked = true
        break
      }
    }
    if (!blocked) stations.push(s)
  }
  return stations
}
