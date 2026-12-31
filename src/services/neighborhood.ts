import type { Point2D, RoadNode, RoadSegment } from '@/types/road-network'
import { distance, projectOnSegment } from './polylineGeometry'
import { riverInset } from './river'
import type { River } from './sceneSettings'
import { cellSize } from './environment'
import type { EnvironmentRaster } from './environmentRaster'

const spacing = 18
const clearance = 14
const radius = 94
const districtSize = 145
export const districtNames = ['青禾里','云锦坊','滨河新城','松林苑','西庭里','星桥园区','东城里','新港街区']

// 固定地块的伪随机样式不随重绘、撤销和工程重开漂移。
function sample(x: number, y: number, seed: number) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1274126177)
  h = Math.imul(h ^ h >>> 13, 1274126177)
  return ((h ^ h >>> 16) >>> 0) / 4294967296
}

export function neighborhood(nodes: Iterable<RoadNode>, roads: Iterable<RoadSegment>, river?:River,
  map?:EnvironmentRaster, autoBuildings=true) {
  const cells = new Map<string,Point2D>()
  const blocked = new Set<string>()
  // 沿道路按段枚举小范围候选，避免扫描相距很远的两个路网之间的空白。
  let budget = 800000
  function stamp(a:Point2D, b:Point2D, width:number, road:boolean) {
    const r = Math.max(road ? radius : 0, width+clearance)
    const n = Math.max(1,Math.ceil(distance(a,b)/radius))
    const dx = (b.x-a.x)/n, dy = (b.y-a.y)/n
    const rx = Math.ceil((Math.abs(dx)+r)/spacing), ry = Math.ceil((Math.abs(dy)+r)/spacing)
    // 输入异常或超大时整层退出，不用残缺的避让数据生成街区。
    budget -= (2*rx+1)*(2*ry+1)*n
    if (!(budget>=0)) return false
    for (let k=0;k<n;k++) {
      const x = a.x+(b.x-a.x)*k/n, y = a.y+(b.y-a.y)*k/n
      for (let i=-rx;i<=rx;i++) for(let j=-ry;j<=ry;j++) {
        const u = Math.floor(x/spacing)+i, v = Math.floor(y/spacing)+j
        const key = u+','+v
        if (blocked.has(key)) continue
        const p = {x:(u+.5)*spacing,y:(v+.5)*spacing}
        const d = distance(p,projectOnSegment(p,a,b))
        if (d < width+clearance) blocked.add(key)
        else if (road && d<=radius && cells.size < 5000) cells.set(key,p)
      }
    }
    return true
  }
  for (const n of nodes) {
    const r = n.polygonVertices.reduce((m,v)=>Math.max(m,distance(n.position,v)),0)
    if (!stamp(n.position,n.position,r,false)) return []
  }
  for (const s of roads) {
    // 模板立交的环道围合区留作绿地，避免把住宅塞在匝道内部。
    if (/^s_loop_[ns][ew]$/.test(s.id) && s.centerLine.length > 8) {
      const a = s.centerLine[3], b = s.centerLine.at(-4)!
      const center = {x:b.x,y:a.y}
      if (!stamp(center,center,distance(center,a),false)) return []
    }
    for(let i=1;i<s.centerLine.length;i++) {
      if (!stamp(s.centerLine[i-1],s.centerLine[i],s.profile.totalWidth/2,true)) return []
    }
  }
  // 手绘范围可远离路网。沿用同一楼栋格网和道路避让，先给用户涂绘的区域分配实例。
  const manual = new Map<string,Point2D>()
  if (map) {
    const minX = Math.floor(map.left*cellSize/spacing), minY = Math.floor(map.top*cellSize/spacing)
    for (let v=minY;v*spacing<(map.top+map.height)*cellSize;v++) {
      for (let u=minX;u*spacing<(map.left+map.width)*cellSize;u++) {
        const x = (u+.5)*spacing, y = (v+.5)*spacing
        if (map.block(x,y)) {
          const key = u+','+v
          manual.set(key,{x,y})
          cells.delete(key)
        }
      }
    }
  }
  const lots = []
  // 大片涂绘时均匀抽取手绘楼栋，避免只填满一端。
  const stride = Math.max(1,Math.ceil(manual.size/1300))
  let index = 0
  for (const [key,{x,y}] of [...manual,...(autoBuildings ? cells : [])]) {
    const painted = map?.block(x,y) ?? false
    if (painted && index++ % stride !== 0) continue
    if (blocked.has(key) || (!painted && (map?.painted(x,y) || sample(x,y,1)<.13))) continue
    if (map?.nearWater(x,y)) continue
    // 同时留出楼角、接触阴影和滨江步道的宽度。
    if (river && riverInset(river,{x,y})>-27) {
      // 在样例江面上覆画陆地时，整栋楼都要留在新岸线以内。
      if (!painted || ![-10,10].every(dx=>[-10,10].every(dy=>map?.block(x+dx,y+dy)))) continue
    }
    const u = Math.floor(x/districtSize), v = Math.floor(y/districtSize)
    const district = Math.floor(sample(u,v,2)*districtNames.length)
    const centerDistance = Math.hypot(x-(u+.5)*districtSize,y-(v+.5)*districtSize)
    const floors = 2+Math.floor(sample(x,y,3)*(district%3===2?8:4))
    lots.push({x,y,district,painted,centerDistance, height:floors*3, width:10+sample(x,y,4)*5, depth:9+sample(x,y,5)*5})
    if (lots.length===1300) break
  }
  return lots
}
