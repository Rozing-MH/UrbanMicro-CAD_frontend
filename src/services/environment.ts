import type { Point2D } from '@/types/road-network'

export type AreaKind = 'BLOCK' | 'RIVER'
export type BrushMode = AreaKind | 'ERASE' | 'RESTORE'
export interface Area { id: number; kind: AreaKind; name: string }
// 地面每格 2 m。按行存储左闭右开区间，0 留白，未记录处使用自动背景。
export type Span = [row: number, start: number, end: number, id: number]
export interface Environment {
  autoBuildings: boolean
  autoRiver: boolean
  areas: Area[]
  spans: Span[]
}
export const defaultEnvironment: Environment = {autoBuildings:true, autoRiver:true, areas:[], spans:[]}
export const cellSize = 2
const maxSize = 2048
const maxCoord = 500000
const isCoord = (n:number) => Number.isInteger(n) && Math.abs(n) <= maxCoord

export function bounds(spans: Span[]) {
  let left = Infinity, right = -Infinity
  for (const [,x,end] of spans) {
    left = Math.min(left,x)
    right = Math.max(right,end)
  }
  const top = spans[0][0]
  return {left,top,width:right-left,height:spans.at(-1)![0]-top+1}
}

export function checkEnvironment(layer: Environment) {
  function check(ok:unknown, detail:string) {
    if (!ok) throw Error('无效的工程文件：环境' + detail)
  }
  check(typeof layer?.autoBuildings === 'boolean' && typeof layer?.autoRiver === 'boolean','背景开关')
  check(Array.isArray(layer.areas) && layer.areas.length <= 64,'区域上限为 64 个')
  check(Array.isArray(layer.spans) && layer.spans.length <= 30000,'行段上限为 30000 条')
  const ids = new Set<number>()
  for (const area of layer.areas) {
    check(isCoord(area?.id) && area.id > 0 && area.id <= 64 && !ids.has(area.id) &&
      (area.kind === 'BLOCK' || area.kind === 'RIVER') &&
      typeof area.name === 'string' && area.name.trim() && area.name.length <= 24,'区域标识、类型或名称')
    ids.add(area.id)
  }
  const used = new Set<number>()
  let lastY = -Infinity, lastEnd = 0
  for (const span of layer.spans) {
    check(Array.isArray(span) && span.length === 4 && span.every(isCoord),'行段格式')
    const [y,x,end,id] = span
    check(x < end && (y > lastY || (y === lastY && x >= lastEnd)) && (!id || ids.has(id)),'行段顺序、重叠或引用')
    if (id) used.add(id)
    lastY = y
    lastEnd = end
  }
  check(used.size === ids.size,'区域引用')
  if (layer.spans.length) {
    const {width,height} = bounds(layer.spans)
    check(width <= maxSize && height <= maxSize,'手绘范围限 4096 × 4096 米')
  }
}

// 只积累本笔覆盖的区间。两次鼠标事件之间按半径插值，快速拖动也保持连续。
export class BrushStroke {
  private rows = new Map<number, [number,number][]>()
  private last?: Point2D
  private minX = Infinity
  private maxX = -Infinity
  private minY = Infinity
  private maxY = -Infinity

  constructor(readonly radius:number) {}

  add(point:Point2D) {
    const {x,y} = point
    this.minX = Math.min(this.minX,x)
    this.maxX = Math.max(this.maxX,x)
    this.minY = Math.min(this.minY,y)
    this.maxY = Math.max(this.maxY,y)
    if (!(Math.abs(x) <= maxCoord*cellSize && Math.abs(y) <= maxCoord*cellSize &&
        this.radius >= 5 && this.radius <= 120 &&
        Math.max(this.maxX-this.minX,this.maxY-this.minY)+2*this.radius <= maxSize*cellSize)) {
      throw Error('单笔超出绘制范围，请移近地面后再试')
    }
    const a = this.last ?? point
    const steps = Math.max(1, Math.ceil(Math.hypot(x-a.x,y-a.y)/(this.radius*.25)))
    for (let i=1;i<=steps;i++) this.stamp(a.x+(x-a.x)*i/steps,a.y+(y-a.y)*i/steps)
    this.last = point
  }

  private stamp(x:number,y:number) {
    const r = this.radius
    for (let row=Math.floor((y-r)/cellSize);row<=(y+r)/cellSize;row++) {
      const dy = (row+.5)*cellSize-y
      if (Math.abs(dy) >= r) continue
      const w = Math.sqrt(r*r-dy*dy)
      let left = Math.ceil((x-w)/cellSize-.5), right = Math.floor((x+w)/cellSize-.5)+1
      if (left >= right) continue
      const intervals = this.rows.get(row) ?? []
      let i = 0
      while (i < intervals.length && intervals[i][1] < left) i++
      let j = i
      while (j < intervals.length && intervals[j][0] <= right) {
        left = Math.min(left,intervals[j][0])
        right = Math.max(right,intervals[j++][1])
      }
      intervals.splice(i,j-i,[left,right])
      this.rows.set(row,intervals)
    }
  }

  spans(): Span[] {
    const spans:Span[] = []
    for (const y of [...this.rows.keys()].sort((a,b)=>a-b)) {
      for (const [l,r] of this.rows.get(y)!) spans.push([y,l,r,0])
    }
    return spans
  }
}

function finish(layer:Environment, spans:Span[], areas=layer.areas): Environment {
  const used = new Set(spans.map(s=>s[3]))
  const result = {...layer,spans,areas:areas.filter(a=>used.has(a.id))}
  checkEnvironment(result)
  return result
}

export function deleteArea(layer:Environment, id:number) {
  return finish(layer,layer.spans.map(s=>s[3] === id ? [s[0],s[1],s[2],0] : s))
}

// 两个有序列表相减，只切开与画笔相交的旧区间。跨区域覆盖时，最后一笔决定归属。
export function paint(layer:Environment, stroke:Span[], target:Area | 'ERASE' | 'RESTORE') {
  const spans:Span[] = []
  let i = 0
  for (const [y,x,end,id] of layer.spans) {
    let start = x
    while (i<stroke.length && (stroke[i][0]<y || (stroke[i][0]===y && stroke[i][2]<=x))) i++
    for (let j=i;j<stroke.length && stroke[j][0]===y && stroke[j][1]<end;j++) {
      const [,l,r] = stroke[j]
      if (start<l) spans.push([y,start,l,id])
      start = Math.max(start,r)
    }
    if (start<end) spans.push([y,start,end,id])
  }
  if (target !== 'RESTORE') {
    for (const [y,l,r] of stroke) spans.push([y,l,r,target === 'ERASE' ? 0 : target.id])
  }
  spans.sort((a,b)=>a[0]-b[0] || a[1]-b[1])
  const merged:Span[] = []
  for (const span of spans) {
    const prev = merged.at(-1)
    if (prev && prev[0]===span[0] && prev[2]===span[1] && prev[3]===span[3]) prev[2]=span[2]
    else merged.push(span)
  }
  const areas = typeof target === 'object' && !layer.areas.some(a=>a.id===target.id)
    ? [...layer.areas,target] : layer.areas
  return finish(layer,merged,areas)
}

// 名称取距面积重心最近的已涂格，即使环形、分离或者擦掉中心也不会落进空洞。
export function areaAnchors(layer:Environment) {
  const sums = new Map<number,{x:number;y:number;n:number}>()
  for (const [row,l,r,id] of layer.spans) {
    if (!id) continue
    const sum = sums.get(id) ?? {x:0,y:0,n:0}
    sum.n += r-l
    sum.x += (r+l)*.5*(r-l)
    sum.y += (row+.5)*(r-l)
    sums.set(id,sum)
  }
  const anchors = new Map<number,Point2D & {distance:number}>()
  for (const [row,l,r,id] of layer.spans) {
    if (!id) continue
    const s = sums.get(id)!
    const x = Math.max(l,Math.min(r-1,Math.floor(s.x/s.n)))+.5
    const y = row+.5, distance = Math.hypot(x-s.x/s.n,y-s.y/s.n)
    if (distance < (anchors.get(id)?.distance ?? Infinity)) anchors.set(id,{x:x*cellSize,y:y*cellSize,distance})
  }
  return anchors
}
