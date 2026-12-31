import type { Point2D } from '@/types/road-network'
import type { River, RiverSections } from './sceneSettings'

function banksAt(rows:RiverSections,s:number) {
  const i=rows.findIndex(row=>row[0]>=s)
  if (i<0) return rows.at(-1)!
  if (i===0) return rows[0]
  const a=rows[i-1], b=rows[i]
  const t=(s-a[0])/(b[0]-a[0]), k=t*t*(3-2*t)
  return [s,a[1]+(b[1]-a[1])*k,a[2]+(b[2]-a[2])*k]
}

// 沿岸单位向量，逆时针转 90 度为岸线偏移方向。与地面着色器共用。
export function riverAxis({axis:[x,y]}:River) {
  const length = Math.hypot(x,y)
  return [x/length,y/length] as const
}

export function riverInset(river:River,{x,y}:Point2D) {
  const [a,b] = riverAxis(river)
  x -= river.origin[0]
  y -= river.origin[1]
  const [,near,far] = banksAt(river.sections,a*x+b*y)
  const d = a*y-b*x
  return Math.min(d-near,far-d)
}

export function riverOutline(river:River) {
  const [a,b] = riverAxis(river)
  const [start,end] = river.previewRange
  const bank=(side:1|2)=>Array.from({length:81},(_,i)=>{
    const s=start+(end-start)*i/80, d=banksAt(river.sections,s)[side]
    return Math.round(river.origin[0]+a*s-b*d)+','+Math.round(river.origin[1]+b*s+a*d)
  })
  return [...bank(1),...bank(2).reverse()].join(' ')
}
