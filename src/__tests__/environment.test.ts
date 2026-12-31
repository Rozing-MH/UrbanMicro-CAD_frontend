import { areaAnchors, BrushStroke, checkEnvironment, defaultEnvironment, deleteArea, paint, type Area, type Span } from '@/services/environment'
import { rasterize } from '@/services/environmentRaster'
import { neighborhood } from '@/services/neighborhood'
import { DEFAULT_PROFILE } from '@/utils/roadProfiles'
import type { RoadSegment } from '@/types/road-network'

const block:Area = {id:1,kind:'BLOCK',name:'西岸'}
const river:Area = {id:2,kind:'RIVER',name:'小溪'}
function line(radius:number,...points:number[][]) {
  const brush = new BrushStroke(radius)
  for (const [x,y] of points) brush.add({x,y})
  return brush.spans()
}

it('U74 fills sparse drags, joins strokes and keeps labels inside the remaining area',()=>{
  const first = paint(defaultEnvironment,line(20,[-300,0],[300,0]),block)
  expect(first.spans.find(s=>s[0]===0)).toEqual([0,-160,160,1])
  const second = paint(first,line(20,[0,-80],[0,80]),river)
  expect(second.spans.filter(s=>s[0]===0)).toEqual([[0,-160,-10,1],[0,-10,10,2],[0,10,160,1]])
  const erased = paint(second,line(30,[0,0]),'ERASE')
  for (const [id,p] of areaAnchors(erased)) {
    expect(erased.spans.some(([y,l,r,n])=>n===id && y===Math.floor(p.y/2) && l*2<=p.x && r*2>p.x)).toBe(true)
  }
  const cleared = deleteArea(erased,river.id)
  expect(cleared.areas).toEqual([block])
  expect(cleared.spans.some(s=>s[3]===river.id)).toBe(false)
  expect(paint(cleared,line(100,[0,0]),'RESTORE').spans.every(s=>s[3]===1)).toBe(true)
  expect(paint(second,line(60,[0,-100],[0,100]),block).areas).toEqual([block])
  expect(first.areas).toEqual([block])
  expect(defaultEnvironment.spans).toHaveLength(0)
})

it('U74 respects streets, water, local erase masks and automatic background switches',()=>{
  const road:RoadSegment = {id:'s',startNodeId:'a',endNodeId:'b',centerLine:[{x:-200,y:0},{x:200,y:0}],
    profile:DEFAULT_PROFILE,length:400,isCurved:false,elevation:{mode:'GROUND',startZ:0,endZ:0}}
  const first = paint(defaultEnvironment,line(100,[0,0]),block)
  const layer = paint(first,line(18,[0,-150],[0,150]),river)
  const map = rasterize(layer.spans,layer)!
  const lots = neighborhood([],[road],undefined,map,false)
  expect(lots.length).toBeGreaterThan(10)
  expect(new Set(lots.map(l=>l.x+','+l.y)).size).toBe(lots.length)
  for (const lot of lots) {
    expect(Math.abs(lot.y)).toBeGreaterThanOrEqual(road.profile.totalWidth/2+14)
    expect(Math.abs(lot.x)).toBeGreaterThan(29)
    expect(lot.painted).toBe(true)
  }
  const blank = paint(layer,line(110,[0,0]),'ERASE')
  expect(neighborhood([],[road],undefined,rasterize(blank.spans,blank)).every(l=>Math.hypot(l.x,l.y)>108)).toBe(true)
  expect(neighborhood([],[],undefined,map,false).length).toBeGreaterThan(lots.length)
})

it('U74 rejects malformed or oversized environment before making a texture',()=>{
  const invalid:Span[][] = [
    [[0,0,0,1]],[[0,-2,2,1],[0,1,4,1]],[[0,0,3,2]],[[0,0,2.5,1]],
    [[-1,0,1,1],[2047,0,1,1]],[[0,-1000,1049,1]],[[0,0,1,0]],
  ]
  for (const spans of invalid) expect(()=>checkEnvironment({...defaultEnvironment,areas:[block],spans})).toThrow()
  expect(()=>line(10,[0,0],[1e10,1e10])).toThrow()
  expect(()=>checkEnvironment({...defaultEnvironment,areas:[block,block],spans:[[1,0,1,1]]})).toThrow()
})

it('U74 clips a self-crossing brush in both directions without mutating history',()=>{
  const loop = line(9,[-30,-30],[30,30],[30,-30],[-30,30])
  const layer = paint(defaultEnvironment,loop,river)
  expect(layer.spans.filter(s=>s[0]===0)).toHaveLength(2)
  expect(paint(layer,loop,river)).toEqual(layer)
  expect(paint(layer,loop,'RESTORE')).toEqual(defaultEnvironment)
  expect(paint(layer,loop,'ERASE').areas).toEqual([])
})
