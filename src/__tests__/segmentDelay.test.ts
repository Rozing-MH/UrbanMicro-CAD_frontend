import { describe, expect, it } from 'vitest'
import { delayText, estimateLane, slowerLane, speedRatioGrade } from '@/services/segmentDelay'
import { delayToLOS } from '@/types/evaluation'
import { heatColor } from '@/composables/useHeatmap'

const sample = (vehicleSeconds: number, avgSpeed: number | null, freeFlowSeconds: number) =>
  ({ vehicleSeconds, avgSpeed, freeFlowSeconds })

describe('U73 路段速度比与时间损失', () => {
  it('同等降速的短匝道和长主线延误秒数不同，评级和热力颜色相同', () => {
    const row = sample(5,20/3.6,2.5)
    for (const length of [49,490]) {
      const estimate = estimateLane(length,1,row)!
      expect(estimate.delay).toBeCloseTo(length*3.6/40)
      expect(estimate.grade).toBe('D')
      expect(heatColor({segmentId:'a', avgSpeed:row.avgSpeed, density:0, volume:0, volumeCapacity:0,
        peakLaneRatio:0, delay:estimate.delay, los:estimate.grade, updatedAt:0, estimate},'DELAY')?.getHexString()).toBe('f1c40f')
    }
    expect(delayToLOS(4.41)).toBe('A')
  })
  it('各分界取较差一级，含整窗停驶', () => {
    expect([1,.80001,.8,.67,.5,.4,.3,0].map(speedRatioGrade)).toEqual(['A','A','B','C','D','E','F','F'])
    expect(estimateLane(100,1,sample(0,null,0))).toBeUndefined()
    const stopped = estimateLane(100,1,sample(4,0,0))!
    expect(delayText(stopped.delay)).toBe('停驶')
    expect(stopped.grade).toBe('F')
    expect(estimateLane(100,1,sample(2,10,2))?.delay).toBe(0)
  })
  it('排队车道不被对向稀释，碎片样本不抢占整段', () => {
    const fast = estimateLane(100,1,sample(25,10,25))!
    const slow = estimateLane(100,2,sample(2,2,.4))!
    const brief = estimateLane(100,3,sample(.1,0,0))!
    expect(slowerLane(fast,slow)).toBe(slow)
    expect(slowerLane(slow,fast)).toBe(slow)
    expect(slowerLane(fast,brief)).toBe(fast)
    expect(slowerLane(brief,slow)).toBe(slow)
    expect(slowerLane(brief,estimateLane(100,4,sample(.6,10,.6))!).laneNumber).toBe(4)
  })
})
