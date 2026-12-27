import type { Point2D, RoadSegment, TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'

function cubic(a: Point2D, b: Point2D, c: Point2D, d: Point2D) {
  return Array.from({length:65},(_,i) => {
    const t = i/64, u = 1-t
    const at = (k: keyof Point2D) => a[k]*u**3 + 3*b[k]*u*u*t + 3*c[k]*u*t*t + d[k]*t**3
    return {x:at('x'),y:at('y')}
  })
}

// 每个分合流端保留节点和一对平行采样点。切口在两点之间，重开后仍可由几何恢复。
function ramp(s: RoadSegment, a: Point2D, b: Point2D, offset: number, category: string) {
  const diamond = category === 'DIAMOND'
  const loop = s.id.startsWith('s_loop_'), semi = s.id.startsWith('s_semi_')
  const reach = loop ? 19 : semi ? 24 : 26
  const sign = loop ? 1 : -1
  const x = Math.sign(b.x), y = Math.sign(a.y), side = semi ? -1 : 1
  const p = {x:x*side*offset,y:a.y+y*sign*reach}
  const q = {x:b.x+x*sign*reach,y:y*side*offset}
  const start = {...p,y:p.y+y*sign*2}, end = {...q,x:q.x+x*sign*2}
  const arc: Point2D[] = []
  if (loop) {
    const center = Math.abs(start.y), radius = center-offset
    for (let i=0;i<=96;i++) {
      const theta = Math.PI*(1-1.5*i/96)
      arc.push({x:x*(center+radius*Math.cos(theta)),y:y*(center+radius*Math.sin(theta))})
    }
  } else if (diamond) {
    arc.push(...cubic(a,{x:75*x,y:a.y},{...end,x:end.x-x*38},end))
  } else if (semi) {
    // 两端平行段分别负责爬坡、降坡。中部曲线在恒定高程上跨主线与邻近匝道。
    const forward = x !== y
    const u = {...start,y:y*84}, v = {...end,x:x*84}
    arc.push(start,{...u,y:y*92},...cubic(u,{...u,y:y*(forward?16:54)},
      {...v,x:x*(forward?54:16)},v),{...v,x:x*92},end)
  } else if (category==='TURBINE') {
    arc.push(...cubic(start,{...start,y:y*184},{...end,x:x*184},end))
  } else {
    // 直连道绕过环道外缘，关于象限角平分线对称，两段在中点共切。
    const mid = {x:x*84,y:y*84}
    arc.push(...cubic(start,{...start,y:130*y},{x:x*49,y:y*119},mid),
      ...cubic(mid,{x:x*119,y:y*49},{...end,x:130*x},end).slice(1))
  }
  s.isCurved = true
  s.centerLine = [
    ...(diamond ? [] : [a,{...p,y:p.y-y*sign*2},p]),
    ...arc,q,{...q,x:q.x-x*sign*2},b,
  ]
  // 坐标 +Y 向下。环形和半定向匝道承担左转，沿对应象限的右侧行驶。
  const forward = (x === y) !== (loop || semi)
  s.profile.lanes[0].direction = forward ? 'FORWARD' : 'BACKWARD'
}

// 采用工程已有的三段道路表达纵坡。渲染、车轮、交点判断和历史重开共用同一高程。
function liftTurbine(data: TopologyData, rules: Pick<RuleData,'ruleSets'>) {
  for (const deck of data.segments.filter(s=>s.id.startsWith('s_semi_'))) {
    const line = deck.centerLine
    const height = Math.sign(line[0].y)===Math.sign(line.at(-1)!.x) ? 12 : 18
    // 两端各保留节点、前切线点、切口和后切线点，第五个点是坡顶。
    const lead = 4
    const first = line[lead], last = line.at(-lead-1)!
    const enter = deck.id+'_a', leave = deck.id+'_b'
    const up = structuredClone(deck), down = structuredClone(deck)
    up.id += '_up'
    down.id += '_down'
    up.endNodeId = deck.startNodeId = enter
    down.startNodeId = deck.endNodeId = leave
    up.elevation.endZ = down.elevation.startZ = height
    deck.elevation.startZ = deck.elevation.endZ = height
    deck.centerLine = line.slice(lead,-lead)
    // 保留分合流识别需要的平行切口及相邻采样点。
    const approach = (points: Point2D[]) => {
      const [a,b,c,d,e] = points
      const at = (t:number) => ({x:d.x+(e.x-d.x)*t,y:d.y+(e.y-d.y)*t})
      return [a,b,c,d,at(1/3),at(2/3),e]
    }
    up.centerLine = approach(line.slice(0,lead+1))
    down.centerLine = approach(line.slice(-lead-1).reverse()).reverse()
    data.segments.push(up,down)
    for (const [id,position,arm] of [[enter,first,up],[leave,last,down]] as const) {
      data.nodes.push({id,position,elevation:height,controlMode:'NONE',polygonVertices:[],
        connectedSegmentIds:[arm.id,deck.id]})
      rules.ruleSets.push({nodeId:id,nodeControlMode:'NONE',trafficLight:null,crosswalkEnabled:false,
        turnRestrictions:[],laneArrows:[],laneConnectors:[],laneRestrictions:[]})
    }
  }
}

/** 仅重建 §7 未编辑的占位立交。内侧左转与外侧右转分站，保留原主线、匝道 ID。 */
export function shapeInterchange(data: TopologyData, rules: Pick<RuleData,'ruleSets'>, category: string) {
  const diamond = category === 'DIAMOND', clover = category === 'CLOVERLEAF'
  const turbine = category==='TURBINE'
  const ramps = data.segments.filter(s => s.profile.lanes.length === 1)
  if (ramps.length !== (clover ? 8 : 4) || ramps.some(s => s.controlPoint || s.centerLine.length !== 3 ||
    !/^s_(loop|ramp|semi|direct)_[ns][ew]$/.test(s.id))) return
  const nodes = new Map(data.nodes.map(n => [n.id,n]))
  // 旧种子均为三点对角直线，已移动的中点或手调路段不重排。
  if (ramps.some(s => {
    const [a,m,b] = s.centerLine
    return a.x !== 0 || b.y !== 0 || m.x !== b.x/2 || m.y !== a.y/2 ||
      Math.abs(a.y) !== (diamond ? 80 : 100) || Math.abs(b.x) !== 100
  })) return
  const arms = data.nodes.filter(n => n.connectedSegmentIds.length > 1)
  if (arms.length !== 4 || arms.some(n => n.tangentHandles?.length)) return
  const main = data.segments.filter(s => s.profile.lanes.length >= 2)
  if (main.some(s=>s.controlPoint || s.centerLine.length !== 2) ||
    !main.some(s=>s.id===(diamond?'s_he_hw':'s_re_rw'))) return
  const offset = Math.max(...main.map(s=>s.profile.totalWidth))/2 + ramps[0].profile.totalWidth/2 + .8
  if (turbine) {
    for (const n of data.nodes) if (n.connectedSegmentIds.length===1) {
      n.position = {x:Math.sign(n.position.x)*490,y:Math.sign(n.position.y)*490}
    }
  }
  for (const n of arms) {
    const point = (r: number) => ({x:Math.sign(n.position.x)*r,y:Math.sign(n.position.y)*r})
    // 涡轮最高层爬升 18 m。扣除水平分合流区和两端竖曲线后，保留足够坡长。
    if (!diamond || n.position.x) n.position = point(diamond ? 175 : turbine ? 430 : 192)
    if (diamond) continue
    const inside = {...n,id:n.id+'_inner',position:point(clover ? 25 : 352),polygonVertices:[]}
    nodes.set(inside.id,inside)
    data.nodes.push(inside)
    rules.ruleSets.push({nodeId:inside.id,nodeControlMode:'YIELD',trafficLight:null,crosswalkEnabled:false,
      turnRestrictions:[],laneArrows:[],laneConnectors:[],laneRestrictions:[]})
    inside.controlMode = 'YIELD'
    const spine = main.find(s => s.id === (n.position.x ? 's_re_rw' : 's_rn_rs'))!
    const first = spine.startNodeId === n.id
    if (first) spine.startNodeId = inside.id
    else spine.endNodeId = inside.id
    data.segments.push({...structuredClone(spine),id:'s_weave_'+n.id,
      startNodeId:first?n.id:inside.id,endNodeId:first?inside.id:n.id})
  }
  if (!diamond && !clover) {
    // 四个半定向左转，旋转对称布置在直连道以内。
    for (const suffix of ['ne','sw','nw','se']) {
      const s = structuredClone(ramps.find(r => r.id.endsWith('_'+suffix))!)
      s.id = (s.id.startsWith('s_direct') ? 's_semi_' : 's_direct_')+suffix
      data.segments.push(s)
    }
  }
  for (const s of data.segments) {
    if (/^s_(loop|semi)_/.test(s.id)) {
      s.startNodeId += '_inner'
      s.endNodeId += '_inner'
    }
    const a = nodes.get(s.startNodeId)!.position, b = nodes.get(s.endNodeId)!.position
    if (s.profile.lanes.length >= 2) s.centerLine = [a,b]
    else ramp(s,a,b,offset,category)
  }
  if (turbine) liftTurbine(data,rules)
  for (const n of arms.concat(data.nodes.filter(n=>n.id.endsWith('_inner')))) {
    n.connectedSegmentIds = data.segments.filter(s=>s.startNodeId===n.id || s.endNodeId===n.id).map(s=>s.id)
  }
}
