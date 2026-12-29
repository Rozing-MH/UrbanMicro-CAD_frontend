import { describe, expect, it } from 'vitest'
import { heatColor, liveColor } from '@/composables/useHeatmap'
import { countBySegment, filterFlights, mergeFlights } from '@/services/flightLineService'
import type { FlightUpdate } from '@/types/simulation'
import type { SegmentMetric } from '@/types/evaluation'

const empty: SegmentMetric = {
  segmentId: 'road', avgSpeed: null, density: 0, volume: 0, volumeCapacity: 0, peakLaneRatio: 0,
  delay: null, los: null, updatedAt: 0,
}

describe('U40 live heatmap', () => {
  it('leaves empty segments clear and clamps only the colour', () => {
    expect(liveColor(0)).toBeNull()
    expect([1,5,9,20].map(n=>liveColor(n)?.getHexString())).toEqual(['2ecc71','f1c40f','e74c3c','e74c3c'])
  })
  it('counts the last actual segment once even for stopped, rerouted or batched traffic', () => {
    const car: FlightUpdate = {id:'one',type:'CAR',progress:.1,
      samples:['a','b','b'].map(segmentId=>({segmentId,x:1,y:1,z:0})),
      plan:{segments:['a','c'],points:[]}}
    const first = mergeFlights(new Map(),[car,{...car,id:'two',type:'BUS'}])
    expect([...countBySegment(first)]).toEqual([['b',2]])
    const next = mergeFlights(first,[{...car,samples:[],plan:undefined}])
    expect([...countBySegment(next)]).toEqual([['b',1]])
    expect(countBySegment(mergeFlights(next,[])).size).toBe(0)
  })
})

describe('E02 heatmap scales', () => {
  it('distinguishes missing samples from measured zero', () => {
    for (const mode of ['SPEED','DELAY','LOS','NONE'] as const) expect(heatColor(empty,mode)).toBeNull()
    expect(heatColor(empty,'VOLUME')?.getHexString()).toBe('2ecc71')
    expect(heatColor({ ...empty, avgSpeed:0 },'SPEED')?.getHexString()).toBe('e74c3c')
    expect(heatColor({ ...empty, delay:0 },'DELAY')?.getHexString()).toBe('2ecc71')
  })
  it('clamps high values, reverses speed and separates lane and segment load', () => {
    const full = { ...empty, avgSpeed:30, delay:90, volumeCapacity:.5, peakLaneRatio:1.2 }
    expect(heatColor(full,'VOLUME')?.getHexString()).toBe('f1c40f')
    expect(heatColor(full,'CONGESTION')?.getHexString()).toBe('e74c3c')
    expect(heatColor(full,'SPEED')?.getHexString()).toBe('2ecc71')
    expect(heatColor(full,'DELAY')?.getHexString()).toBe('e74c3c')
  })
  it.each([
    ['A','2ecc71'], ['B','58c177'], ['C','f1c40f'], ['D','e67e22'], ['E','e74c3c'], ['F','c0392b'],
  ] as const)('maps grade %s to its discrete badge color', (los,color) => {
    expect(heatColor({ ...empty, los },'LOS')?.getHexString()).toBe(color)
  })
})

it('E02 keeps driven history and replaces abandoned navigation even after a stop', () => {
  const update: FlightUpdate = {
    id:'bus', type:'BUS', progress:.5, samples:[{ segmentId:'a', x:1, y:2, z:3 }],
    plan:{ segments:['a','b','c'], points:[] },
  }
  const first = mergeFlights(new Map(),[update])
  const stopped = mergeFlights(first,[{ ...update, plan:undefined }])
  expect(stopped.get('bus')?.history).toHaveLength(1)
  const changed = mergeFlights(stopped,[{ ...update, samples:[{ segmentId:'b', x:10, y:3, z:4 }],
    plan:{ segments:['b','d'], points:[] } }])
  expect(changed.get('bus')?.history).toEqual([{x:1,y:2,z:3},{x:10,y:3,z:4}])
  expect(filterFlights(changed,'BUS',new Set(['a']))).toHaveLength(1)
  expect(filterFlights(changed,'',new Set(['d']))).toHaveLength(1)
  expect(filterFlights(changed,'BUS',new Set(['c']))).toHaveLength(0)
  expect(filterFlights(changed,'TRUCK',new Set())).toHaveLength(0)
  expect(mergeFlights(changed,[]).size).toBe(0)
})
