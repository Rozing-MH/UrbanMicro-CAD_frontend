import { describe, expect, it } from 'vitest'
import { delayText, estimateSegmentDelay } from '@/services/segmentDelay'
import { delayToLOS } from '@/types/evaluation'

const sample = (vehicleSeconds: number, avgSpeed: number | null, limitKmh=36) =>
  ({ row: { vehicleSeconds, avgSpeed }, limitKmh })

describe('U72 无信号路网路段延误估算', () => {
  it('按车道限速扣除自由行驶时间，再用实驶里程外推，不让超速抵消其他车道的损失', () => {
    // 5 车秒跑 25 米，损失 2.5 秒。另一道 1 车秒跑 25 米，限速 20 m/s。
    const delay = estimateSegmentDelay(400,[sample(5,5),sample(1,25,72),sample(0,null)])
    expect(delay).toBe(20)
    expect(delayToLOS(delay!)).toBe('B')
    expect(estimateSegmentDelay(400,[sample(2,10)])).toBe(0)
  })
  it('空窗、停车、部分停车分开处理', () => {
    expect(estimateSegmentDelay(100,[sample(0,null)])).toBeNull()
    expect(estimateSegmentDelay(100,[sample(1,5,0)])).toBeNull()
    const stopped = estimateSegmentDelay(100,[sample(4,0)])
    expect(delayText(stopped)).toBe('停驶')
    expect(delayToLOS(stopped!)).toBe('F')
    expect(estimateSegmentDelay(100,[sample(4,0),sample(2,10)])).toBe(20)
  })
})
