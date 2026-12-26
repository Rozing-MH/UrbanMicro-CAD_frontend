import { idm } from '@/services/simulationMotion'
import { DEFAULT_IDM } from '@/types/simulation'

describe('S02 longitudinal acceleration before integration', () => {
  it('respects the vehicle and configured acceleration ceilings', () => {
    expect(idm(0,10,'CAR',DEFAULT_IDM)).toBe(1.4)
    expect(idm(0,10,'TRUCK',DEFAULT_IDM)).toBe(1.2)
    expect(idm(0,10,'BUS',{...DEFAULT_IDM,maxAcceleration:4})).toBe(1.5)
    expect(idm(10,10,'CAR',DEFAULT_IDM)).toBe(0)
  })

  it('uses the configured time headway, exponent and braking in metres and seconds', () => {
    const params = {...DEFAULT_IDM,delta:2,comfortableDeceleration:1,maxAcceleration:1,safeTimeHeadway:2}
    // Desired gap = 2 + 5*2 + 5*(5-3)/2 = 17 m.
    expect(idm(5,10,'CAR',params,{speed:3,gap:34})).toBeCloseTo(.5)
  })

  it('holds the standstill gap and does not square a negative closing term', () => {
    expect(idm(0,10,'CAR',DEFAULT_IDM,{speed:0,gap:2})).toBe(0)
    const free = idm(3,10,'CAR',DEFAULT_IDM)
    expect(idm(3,10,'CAR',DEFAULT_IDM,{speed:15,gap:4})).toBeCloseTo(free-1.4/4)
  })

  it('keeps raw emergency braking visible for MOBIL safety decisions', () => {
    const acceleration = idm(9,50/3.6,'CAR',DEFAULT_IDM,{speed:10,gap:6.5})
    expect(acceleration).toBeCloseTo(-4.28498,4)
    expect(Number.isFinite(idm(9,10,'CAR',DEFAULT_IDM,{speed:0,gap:0}))).toBe(true)
  })
})
