import type { SimulationOptions, SimulationStats, TrajectorySample } from '@/types/simulation'
import { isAxiosError } from 'axios'
import apiClient, { getApiError, isApiSuccess, type ApiResponse, type PageResponse } from './client'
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

async function pdf(request: Promise<{data: Blob}>): Promise<Blob> {
  let data: Blob
  try {
    data = (await request).data
  } catch (error) {
    if (!isAxiosError(error) || !(error.response?.data instanceof Blob)) throw error
    data = error.response.data
  }
  if (data.type === 'application/pdf' && await data.slice(0,5).text() === '%PDF-') return data
  const message = await data.text()
  let detail: ApiResponse<unknown>
  try { detail = JSON.parse(message) } catch { throw Error('未收到有效的 PDF 文件') }
  throw Error(getApiError(detail ?? {}, '生成或下载 PDF 失败'))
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

  exportReport(context: ReportWindow, metrics: ReportMetrics, heatmapImage: string, legend: string, result:ArchivedWindow) {
    const { projectId, ...window } = context
    const { laneMetrics, intersectionLos, segmentMetrics } = metrics
    return pdf(apiClient.post('/reports/export', {
      projectId, format:'PDF', laneMetrics, intersectionLos,
      flightLineData:{version:1,...result},
      heatmapConfig:{ ...window, heatmapImage, legend, segmentMetrics },
    }, {responseType:'blob'}))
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
