import type { Point2D, RoadSegment } from '@/types/road-network'

// 沿江大道中心线 2x + y + 300 = 0。按沿岸里程记录近、远岸向西北偏移的米数。
// 南端在下桥回转匝道外侧放宽陆地。示意岸线供地面着色、建筑避让和缩略图共用。
export const riverSections = [
  [-1300, 82, 304], [-730, 40, 353], [-290, 63, 313],
  [20, 47, 332], [245, 56, 310], [515, 126, 362],
  [810, 63, 324], [1370, 91, 395],
] as const

export function hasBayiRiver(roads: ReadonlyMap<string,RoadSegment>) {
  return roads.get('bayi')?.profile.id==='bridge-4' || roads.get('yanjiang')?.profile.id==='bayi-bank'
}

function bankAt(s:number, side:1|2) {
  const i=riverSections.findIndex(row=>row[0]>=s)
  if (i<0) return riverSections.at(-1)![side]
  if (i===0) return riverSections[0][side]
  const a=riverSections[i-1], b=riverSections[i]
  const t=(s-a[0])/(b[0]-a[0])
  return a[side]+(b[side]-a[side])*t*t*(3-2*t)
}

// 沿横断面到最近岸线的距离。正值为水面，负值在岸上。
export function riverInset({x,y}:Point2D) {
  const s=(2*y-x)/Math.sqrt(5), d=-(2*x+y+300)/Math.sqrt(5)
  return Math.min(d-bankAt(s,1),bankAt(s,2)-d)
}

export function riverOutline() {
  const bank=(side:1|2)=>Array.from({length:81},(_,i)=>{
    const s=-800+i*25, d=bankAt(s,side)+300/Math.sqrt(5)
    return Math.round((-s-2*d)/Math.sqrt(5))+','+Math.round((2*s-d)/Math.sqrt(5))
  })
  return [...bank(1),...bank(2).reverse()].join(' ')
}
