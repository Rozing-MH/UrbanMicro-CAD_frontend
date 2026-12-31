import type { RoadNode, RoadSegment } from '@/types/road-network'
import { VEHICLE_SPECS, type VehicleType } from '@/types/simulation'
import { DEFAULT_PROFILE } from '@/utils/roadProfiles'
import { vehicleGeometry } from '@/utils/vehicleGeometry'
import { neighborhood } from '@/services/neighborhood'
import { riverInset, riverOutline } from '@/services/river'
import { catalogSettings } from '@/services/sceneSettings'
import { distance,projectOnPolyline } from '@/services/polylineGeometry'
import { clippedSections,junctionLayout,junctionSurface } from '@/services/junctionGeometry'

const roads: RoadSegment[] = [{id:'main',startNodeId:'hub',endNodeId:'a',
  profile:DEFAULT_PROFILE,centerLine:[{x:0,y:0},{x:160,y:0}],
  length:160,isCurved:false,elevation:{mode:'GROUND',startZ:0,endZ:0}},
{id:'ramp',startNodeId:'hub',endNodeId:'b',
  profile:{...DEFAULT_PROFILE,totalWidth:3.5,lanes:[DEFAULT_PROFILE.lanes[0]],sidewalk:{leftWidth:0,rightWidth:0,hasCurb:false}},
  centerLine:[{x:0,y:0},{x:60,y:45},{x:100,y:110}],
  length:151.32,isCurved:true,elevation:{mode:'BRIDGE',startZ:0,endZ:6}}]
const hub: RoadNode = {id:'hub',position:{x:0,y:0},connectedSegmentIds:['main','ramp'],
  polygonVertices:[],controlMode:'NONE',elevation:0}

it('U02 smooths a sloped narrow entrance while keeping both cuts and upward faces',()=>{
  const layout = junctionLayout(hub,new Map(roads.map(s=>[s.id,s])))!
  const mesh = junctionSurface({...hub,polygonVertices:layout.vertices},layout)!
  const p = mesh.positions
  expect(p.length).toBeGreaterThan((layout.vertices.length+1)*3)
  for(let i=0;i<mesh.indices.length;i+=3) {
    const b=mesh.indices[i+1]*3, c=mesh.indices[i+2]*3
    expect(p[b+2]*p[c]-p[b]*p[c+2]).toBeGreaterThan(0)
  }
  for(const [i,arm] of layout.arms.entries()) for(const v of layout.vertices.slice(i*3,i*3+2)) {
    expect(p.some((x,k)=>k%3===0 && x===Math.fround(v.x) && p[k+1]===Math.fround(arm.section.z) &&
      p[k+2]===Math.fround(v.y))).toBe(true)
  }
})

it.each([0,6,-6])('U18 keeps the shared fork level and eases both ramp directions, rise=%s',rise=>{
  const ramps = [-1,1].map(side=>{
    const centerLine = [0,24,26,28,60,90,130].map(x=>({x,y:x ? side*7.55 : 0}))
    const s = {...roads[1],id:'branch'+side,centerLine,
      elevation:{...roads[1].elevation,startZ:6,endZ:6+rise}}
    return side<0 ? s : {...s,centerLine:centerLine.reverse(),startNodeId:'c',endNodeId:hub.id,
      elevation:{...s.elevation,startZ:6+rise,endZ:6}}
  })
  const main = {...roads[0],elevation:{...roads[0].elevation,startZ:6,endZ:6}}
  const entry = {...main,id:'entry',centerLine:[hub.position,{x:-160,y:0}]}
  const segments = new Map([main,entry,...ramps].map(s=>[s.id,s]))
  const node = {...hub,elevation:6,connectedSegmentIds:[...segments.keys()]}
  const layout = junctionLayout(node,segments)!
  expect(layout.transition).toBeDefined()
  const mesh = junctionSurface({...node,polygonVertices:layout.vertices},layout)!
  expect(mesh.positions.every((v,k)=>k%3!==1 || v===6)).toBe(true)
  for (const s of ramps) {
    const rows = clippedSections(s,new Map([[hub.id,layout]]))!
    if (s.endNodeId===hub.id) rows.reverse()
    expect(rows[0].z).toBe(6)
    expect(rows.at(-1)!.z).toBe(6+rise)
    let prev = 0
    for (const [i,b] of rows.slice(1).entries()) {
      const a = rows[i]
      const grade = (b.z-a.z)/Math.abs(b.arc-a.arc)
      expect(grade*rise).toBeGreaterThanOrEqual(0)
      expect(Math.abs(grade-prev)).toBeLessThan(.006)
      prev = grade
    }
  }
})

it('U04 keeps deterministic lots outside the road, elevated ramp and junction envelope',()=>{
  const boundary = {...hub,polygonVertices:[{x:45,y:0}]}
  const lots = neighborhood([boundary],roads)
  expect(lots.length).toBeGreaterThan(5)
  expect(neighborhood([boundary],structuredClone(roads))).toEqual(lots)
  for(const lot of lots) {
    expect(distance(lot,hub.position)).toBeGreaterThanOrEqual(45+14)
    for (const s of roads) expect(distance(lot,projectOnPolyline(lot,s.centerLine)!))
      .toBeGreaterThanOrEqual(s.profile.totalWidth/2+14)
  }
  expect(neighborhood([],[])).toEqual([])
})

it('U70 keeps the preview and building exclusion on the same banks',()=>{
  const river = catalogSettings({key:'builtin:bayi',river:true}).river!
  for (const point of riverOutline(river).split(' ')) {
    const [x,y]=point.split(',').map(Number)
    expect(Math.abs(riverInset(river,{x,y}))).toBeLessThan(1)
  }
  for (const [s,near,far] of river.sections) {
    const cross=(offset:number)=>{
      const d=offset+300/Math.sqrt(5)
      return riverInset(river,{x:(-s-2*d)/Math.sqrt(5),y:(2*s-d)/Math.sqrt(5)})
    }
    expect(cross(near-20)).toBeCloseTo(-20)
    expect(cross(far+20)).toBeCloseTo(-20)
    expect(cross((near+far)/2)).toBeGreaterThan(100)
  }
})

it('U08 densifies empty lots without overlapping buildings or filling the loop',()=>{
  const loop = {...roads[1],id:'s_loop_ne',centerLine:[
    {x:0,y:25},{x:9,y:42},{x:9,y:44},{x:9,y:46},{x:46,y:83},
    {x:83,y:46},{x:46,y:9},{x:44,y:9},{x:42,y:9},{x:25,y:0},
  ]}
  const lots = neighborhood([],[loop])
  expect(lots.length).toBeGreaterThan(60)
  for(const [i,lot] of lots.entries()) {
    expect(distance(lot,{x:46,y:46})).toBeGreaterThanOrEqual(37+14)
    const intersects = lots.slice(i+1).some(other=>
      Math.abs(lot.x-other.x)<(lot.width+other.width)/2 &&
      Math.abs(lot.y-other.y)<(lot.depth+other.depth)/2)
    expect(intersects).toBe(false)
  }
})

it.each(Object.keys(VEHICLE_SPECS) as VehicleType[])('U03 builds a colored %s model within its longitudinal footprint',type=>{
  const body = vehicleGeometry(type,0x5ca3ca)
  body.computeBoundingBox()
  expect(body.attributes.color.count).toBe(body.attributes.position.count)
  expect(new Set(body.attributes.color.array).size).toBeGreaterThan(6)
  expect(body.boundingBox!.min.y).toBeGreaterThan(-.7)
  expect(body.boundingBox!.max.z).toBeLessThanOrEqual(VEHICLE_SPECS[type].length/2+.001)
  expect(body.boundingBox!.min.z).toBeGreaterThanOrEqual(-VEHICLE_SPECS[type].length/2-.001)
  body.dispose()
})
