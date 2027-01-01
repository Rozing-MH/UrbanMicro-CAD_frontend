import type { SimulationOptions, SimulationStats, TrajectorySample } from '@/types/simulation'
import { isAxiosError } from 'axios'
import apiClient, { exceedsBodyLimit, getApiError, isApiSuccess, type ApiResponse, type PageResponse } from './client'
import type { ReportMetrics, ReportWindow } from '@/services/csvExport'

export interface ReportSummary extends ReportWindow {
  id: string
  createdAt: string
  networkLOS: string | null
  averageDelay: number | null
  trajectoryCount?: number
}

interface ArchivedWindow {
  stats:SimulationStats
  options:SimulationOptions
  samples:TrajectorySample[]
}

interface ReportDetail extends Pick<ReportMetrics,'laneMetrics' | 'intersectionLos'> {
  flightLineData?: ArchivedWindow
  heatmapConfig: Pick<ReportMetrics,'segmentMetrics'>
}

export class ArchiveSizeError extends Error {
  constructor() {
    super('本时段数据过大，未归档。请先下载车辆轨迹和评估指标 CSV，再尝试归档车流较少的时段。')
  }
}

async function pdf(request: Promise<{data: Blob}>, exporting = false): Promise<Blob> {
  let data: Blob
  let status: number | undefined
  try {
    data = (await request).data
  } catch (error) {
    if (!isAxiosError(error)) throw error
    status = error.response?.status
    if (exporting && status === 413) throw new ArchiveSizeError()
    if (!(error.response?.data instanceof Blob)) throw error
    data = error.response.data
  }
  if (data.type === 'application/pdf' && await data.slice(0,5).text() === '%PDF-') return data
  const message = await data.text()
  let detail: ApiResponse<unknown>
  try { detail = JSON.parse(message) } catch { throw Error('未收到有效的 PDF 文件') }
  const reason = getApiError(detail ?? {}, '生成或下载 PDF 失败')
  // JSON 字段合计字符数由服务端校验，其他 400 仍显示具体原因。
  if (exporting && status === 400 && reason === '报表数据过大') throw new ArchiveSizeError()
  throw Error(reason)
}

export const reportApi = {
  async list(projectId: string, page = 1) {
    const res = await apiClient.get<ApiResponse<ReportSummary[] | PageResponse<ReportSummary>>>('/reports',
      { params: {projectId,page,size:5} })
    const data = res.data.data
    if (!isApiSuccess(res.data) || !data) throw Error('无法读取归档列表')
    if (Array.isArray(data)) return {items:data,total:data.length}
    const items = data.records ?? data.content ?? data.items
    if (!Array.isArray(items)) throw Error('归档列表格式错误')
    return {items,total:data.total}
  },

  async exportReport(context: ReportWindow, metrics: ReportMetrics, heatmapImage: string, legend: string, result:ArchivedWindow) {
    const { projectId, ...window } = context
    const { laneMetrics, intersectionLos, segmentMetrics } = metrics
    const json = JSON.stringify({
      projectId, format:'PDF', laneMetrics, intersectionLos,
      flightLineData:{version:1,...result},
      heatmapConfig:{ ...window, heatmapImage, legend, segmentMetrics },
    })
    if (exceedsBodyLimit(json)) throw new ArchiveSizeError()
    return pdf(apiClient.post('/reports/export', json, {responseType:'blob'}), true)
  },

  downloadPdf(id: string) {
    return pdf(apiClient.get('/reports/' + id + '/download-pdf', {responseType:'blob'}))
  },

  async trajectory(id:string) {
    const res = await apiClient.get<ApiResponse<ReportDetail>>('/reports/'+id)
    const samples = res.data.data?.flightLineData?.samples
    if (!isApiSuccess(res.data) || !Array.isArray(samples)) throw Error('该归档没有车辆轨迹')
    return samples
  },

  async metrics(id: string): Promise<ReportMetrics> {
    const res = await apiClient.get<ApiResponse<ReportDetail>>('/reports/' + id)
    const data = res.data.data
    if (!data || !Array.isArray(data.heatmapConfig?.segmentMetrics)) throw Error('归档缺少指标数据')
    return { ...data, segmentMetrics:data.heatmapConfig.segmentMetrics }
  },
}
