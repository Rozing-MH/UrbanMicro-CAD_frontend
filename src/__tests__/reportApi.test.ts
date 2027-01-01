import { afterEach, describe, expect, it, vi } from 'vitest'
import client, { exceedsBodyLimit } from '@/api/client'
import { ArchiveSizeError, reportApi } from '@/api/reportApi'
import { emptyWindow, simulationDefaults } from '@/types/simulation'

afterEach(() => { vi.restoreAllMocks() })

function archive(legend = '流量') {
  return reportApi.exportReport(
    { projectId:'test', projectVersion:2, windowEnd:5 },
    { segmentMetrics:[], laneMetrics:[], intersectionLos:[] },
    'image', legend, {
      stats:{ ...emptyWindow(), windowEnd:5, totalVehicles:0, completedVehicles:0, unserved:{} },
      options:simulationDefaults(), samples:[],
    },
  )
}

describe('P04-D 归档容量', () => {
  it('按 UTF-8 字节判断，允许刚好达到请求上限', () => {
    const exact = JSON.stringify('测'.repeat(699_999)+'x')
    expect(exceedsBodyLimit(exact)).toBe(false)
    expect(exceedsBodyLimit(exact+' ')).toBe(true)
  })

  it('超出请求上限时不上传', async () => {
    const post = vi.spyOn(client,'post')
    await expect(archive('测'.repeat(700_000))).rejects.toBeInstanceOf(ArchiveSizeError)
    expect(post).not.toHaveBeenCalled()
  })

  it('识别服务端字符上限和代理返回的非 JSON 413，保留普通错误原因', async () => {
    const rejected = (status:number, text:string) => ({
      isAxiosError:true, response:{status, data:new Blob([text])},
    })
    vi.spyOn(client,'post')
      .mockRejectedValueOnce(rejected(400,'{"message":"报表数据过大"}'))
      .mockRejectedValueOnce(rejected(413,'<html>Payload Too Large</html>'))
      .mockRejectedValueOnce(rejected(400,'{"message":"轨迹采样无效"}'))
    await expect(archive()).rejects.toBeInstanceOf(ArchiveSizeError)
    await expect(archive()).rejects.toBeInstanceOf(ArchiveSizeError)
    await expect(archive()).rejects.toThrow('轨迹采样无效')
  })
})
