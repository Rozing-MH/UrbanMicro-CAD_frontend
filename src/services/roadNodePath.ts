import type { RoadNetwork } from '@/types/road-network'
import { distance, polylineLength } from './polylineGeometry'
import { outward } from './roadConnections'

/** 编辑按无向道路拓扑找最短中心线。固定搜索方向，反选等长环路时仍经过同一侧。 */
export function roadNodePath(road: Pick<RoadNetwork,'nodes'|'segments'>, from: string, to: string, exclude?:string): string[] {
  const reverse = from > to
  const [start, end] = reverse ? [to, from] : [from, to]
  const goal = road.nodes.get(end)
  if (!goal || !road.nodes.has(start)) return []

  // A* 以剩余直线距离为下界，实际代价包括所有弯道采样。
  const costs = new Map([[start, 0]])
  const previous = new Map<string,string>()
  const open = new Map([[start, 0]])
  while (open.size) {
    let current = '', best = Infinity
    for (const [id, estimate] of open) {
      if (estimate < best || (estimate === best && id < current)) {
        current = id
        best = estimate
      }
    }
    open.delete(current)
    if (current === end) {
      const path = [end]
      while (current !== start) {
        current = previous.get(current)!
        path.push(current)
      }
      return reverse ? path : path.reverse()
    }
    for (const id of road.nodes.get(current)!.connectedSegmentIds) {
      const s = road.segments.get(id)
      if (!s || (s.startNodeId !== current && s.endNodeId !== current)) continue
      const next = s.startNodeId === current ? s.endNodeId : s.startNodeId
      if (next === exclude) continue
      const node = road.nodes.get(next)
      if (!node) continue
      const cost = costs.get(current)! + polylineLength(s.centerLine)
      if (!(cost < (costs.get(next) ?? Infinity))) continue
      costs.set(next, cost)
      previous.set(next, current)
      open.set(next, cost + distance(node.position, goal.position))
    }
  }
  return []
}

/** 暂时绕开所点节点，在每对相邻节点之间找路。断头支路无法返回，因此不入环。 */
export function roadCycles(road: Pick<RoadNetwork,'nodes'|'segments'>, start:string, via?:string):string[][] {
  const origin=road.nodes.get(start)
  if (!origin) return []
  const neighbors=new Set<string>()
  for (const id of origin.connectedSegmentIds) {
    const s=road.segments.get(id)
    if (!s) continue
    const other=s.startNodeId===start?s.endNodeId:s.startNodeId
    if (other!==start) neighbors.add(other)
  }
  const ends=[...neighbors].sort()
  const rings:{ids:string[];length:number;smooth:boolean}[]=[]
  function add(ids:string[]) {
    if (ids.length<3) return
    const edges=ids.map((a,k)=>{
      const b=ids[(k+1)%ids.length]
      return road.nodes.get(a)!.connectedSegmentIds.find(id=>road.nodes.get(b)!.connectedSegmentIds.includes(id))
    })
    if (via && !edges.includes(via)) return
    const reverse=[start,...ids.slice(1).reverse()]
    const ordered=ids[1]<ids.at(-1)!?ids:reverse
    if (rings.some(r=>r.ids.length===ordered.length && ordered.every((id,i)=>r.ids[i]===id))) return
    const links=edges.map(id=>road.segments.get(id!)!)
    const length=links.reduce((sum,s)=>sum+polylineLength(s.centerLine),0)
    const smooth=links.every((s,i)=>{
      const a=outward(s,ids[i]),b=outward(links[(i+links.length-1)%links.length],ids[i])
      return a.x*b.x+a.y*b.y<-.95
    })
    rings.push({ids:ordered,length,smooth})
  }
  // 圆环可能被穿越道路截成更短的小环。先沿切向最直的出路穿过路口，再补其它候选。
  for (const first of origin.connectedSegmentIds) {
    if (via && first!==via) continue
    const seen=new Set([start])
    let id=start, edge=first
    while (true) {
      const s=road.segments.get(edge)
      if (!s) break
      id=s.startNodeId===id?s.endNodeId:s.startNodeId
      if (id===start) { add([...seen]); break }
      const n=road.nodes.get(id)
      if (!n || seen.has(id)) break
      seen.add(id)
      const incoming=outward(s,id)
      let best=Infinity, next=''
      for (const candidate of n.connectedSegmentIds) {
        if (candidate===edge) continue
        const other=road.segments.get(candidate)
        if (!other) continue
        const d=outward(other,id)
        const score=d.x*incoming.x+d.y*incoming.y
        if (score<best) { best=score; next=candidate }
      }
      if (!next) break
      edge=next
    }
  }
  for (let i=0;i<ends.length;i++) for (let j=i+1;j<ends.length;j++) {
    const path=roadNodePath(road,ends[i],ends[j],start)
    if (path.length>=2) add([start,...path])
  }
  return rings.sort((a,b)=>Number(b.smooth)-Number(a.smooth) || a.length-b.length).map(r=>r.ids)
}
