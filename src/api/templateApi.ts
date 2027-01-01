import apiClient, { getApiError, isApiSuccess, type ApiResponse } from './client'
import { isAxiosError } from 'axios'
import type { CrossSectionProfile } from '@/types/road-network'
import { readSection } from '@/services/legacySection'
import { sectionWidth, validSectionCapabilities } from '@/utils/roadProfiles'
import { catalogCounts, sectionFromTemplate } from '@/domain/scene-serializer/template-scene'

export interface UserTemplatePayload {
  name: string
  category: 'CUSTOM'
  profile: CrossSectionProfile
}

export interface TemplateDTO {
  id: string
  name: string
  category: string
  snapshotData?: unknown
  thumbnailUrl?: string
  profile?: CrossSectionProfile
}

function extractCrossSection(template: TemplateDTO): CrossSectionProfile | null {
  const snapshot = template.snapshotData as { profile?: CrossSectionProfile } | undefined
  const profile = template.profile ?? snapshot?.profile ?? sectionFromTemplate(snapshot, template.id, template.name)
  return profile ? readSection(profile) : null
}

function validSection(p:CrossSectionProfile): boolean {
  return !!p?.id && Array.isArray(p.lanes) && p.lanes.length > 0 &&
    p.lanes.every(l => l?.id && Number.isFinite(l.width) && l.width>0 &&
      ['CAR','BUS','BIKE','TRAM'].includes(l.type) && ['FORWARD','BACKWARD','BOTH'].includes(l.direction)) &&
    validSectionCapabilities(p) && new Set(p.lanes.map(l=>l.id)).size===p.lanes.length &&
    !!p.median && ['NONE','PAINTED','CONCRETE','GRASS','BARRIER'].includes(p.median.type) &&
    !!p.sidewalk && [p.median.width,p.sidewalk.leftWidth,p.sidewalk.rightWidth].every(w=>Number.isFinite(w) && w>=0) &&
    Number.isFinite(p.totalWidth) && Math.abs(sectionWidth(p)-p.totalWidth)<1e-5 &&
    (!p.approach || (typeof p.approach.atStart==='boolean' && Array.isArray(p.approach.turns) && p.approach.turns.length > 0 &&
      p.approach.turns.every(row=>Array.isArray(row) && row.length>0 && row.every(t=>['LEFT','RIGHT','STRAIGHT','U_TURN'].includes(t)))))
}

type ReportSkipped = (names: string[]) => void

async function fetchSections(category: 'ROAD_SECTION' | 'CUSTOM', report?: ReportSkipped): Promise<CrossSectionProfile[]> {
  const res = await apiClient.get<ApiResponse<TemplateDTO[]>>('/templates?category=' + category)
  if (!isApiSuccess(res.data) || !Array.isArray(res.data.data)) throw new Error('横断面加载失败')
  const skipped: string[] = []
  const sections: CrossSectionProfile[] = []
  for (const template of res.data.data) {
    try {
      const profile = extractCrossSection(template)
      // CUSTOM 也含系统及个人场景。列表只返回 counts，完整变体在详情接口。
      const data = template.snapshotData as { counts?: unknown; variants?: unknown; topologyData?: unknown; topology?: unknown } | undefined
      if (!profile && category === 'CUSTOM' &&
        (Array.isArray(data?.counts) || data?.variants || data?.topologyData || data?.topology)) continue
      if (profile && validSection(profile)) {
        sections.push({ ...profile, name: template.name || profile.name })
        continue
      }
    } catch {
      // 单个旧模板不能阻塞其余有效断面。
    }
    skipped.push(template?.name || template?.id || '未命名')
  }
  report?.(skipped)
  return sections
}

export interface AssetSummary {
  id:string
  name:string
  category:string
  thumbnail:string
  key?:string
  system?:boolean
  counts?:number[]
  detail?:string
  roads?:string
  viewBox?:string
}

export const templateApi = {
  async catalogVersion(): Promise<string | null> {
    try {
      const res = await apiClient.get<ApiResponse<string>>('/templates/catalog/version')
      if (!isApiSuccess(res.data)) throw new Error('目录版本读取失败')
      const version = res.data.data
      return typeof version === 'string' && version ? version : null
    } catch (error) {
      // 旧服务没有版本接口。仍按每次加载重新取详情和断面的协议工作。
      if (isAxiosError(error) && error.response?.status === 404) return null
      throw error
    }
  },

  async settings() {
    const res = await apiClient.get<ApiResponse<TemplateDTO[]>>('/templates?category=SYSTEM_CONFIG')
    if (!isApiSuccess(res.data) || res.data.data?.length!==1) throw new Error('系统配置缺失，请检查数据库升级')
    return res.data.data[0].snapshotData as import('@/services/systemCatalog').SystemSettings
  },

  async listSystemSections(report?: ReportSkipped): Promise<CrossSectionProfile[]> {
    const sections = await fetchSections('ROAD_SECTION', report).catch(() => {
      throw new Error('系统横断面加载失败，请检查连接并刷新')
    })
    if (!sections.length) throw new Error('系统横断面为空，请检查数据库迁移并刷新')
    return sections
  },

  async listCustomSections(report?: ReportSkipped): Promise<CrossSectionProfile[]> {
    return fetchSections('CUSTOM', report)
  },

  async getCrossSection(id: string): Promise<CrossSectionProfile | null> {
    try {
      const res = await apiClient.get<ApiResponse<TemplateDTO>>(`/templates/${id}`)
      return res.data.data ? extractCrossSection(res.data.data) : null
    } catch {
      const res = await apiClient.get<ApiResponse<CrossSectionProfile>>(`/templates/cross-sections/${id}`)
      return res.data.data ? readSection(res.data.data) : null
    }
  },

  async saveCrossSection(payload: UserTemplatePayload): Promise<TemplateDTO> {
    const res = await apiClient.post<ApiResponse<TemplateDTO>>('/templates', payload).catch(error => {
      if (isAxiosError<ApiResponse<never>>(error) && error.response?.data?.message) {
        throw new Error(error.response.data.message)
      }
      throw new Error('模板保存失败，请检查网络后重试')
    })
    if (!isApiSuccess(res.data) || !res.data.data?.id) {
      throw new Error(getApiError(res.data, '模板保存失败，请重试'))
    }
    return res.data.data
  },

  async listAssets(category?: string): Promise<AssetSummary[]> {
    const url = category ? `/templates?category=${encodeURIComponent(category)}` : '/templates'
    const res = await apiClient.get<ApiResponse<TemplateDTO[]>>(url)
    if (!isApiSuccess(res.data) || !Array.isArray(res.data.data)) throw new Error('样例列表加载失败')
    return res.data.data.flatMap(t => {
      const data = t.snapshotData as (Partial<AssetSummary> & {profile?:unknown}) | undefined
      if (t.profile || data?.profile) return []
      // 老场景直接内嵌拓扑，不要求提供主线选项。
      const catalog = data && typeof data==='object' && !('topologyData' in data || 'topology' in data)
        && ('counts' in data || 'variants' in data || 'key' in data)
      return [{id:t.id,name:t.name,category:t.category,thumbnail:t.thumbnailUrl ?? '',
        key:data?.key,system:data?.system,counts:catalog ? catalogCounts(data.counts) : undefined,
        detail:data?.detail,roads:data?.roads,viewBox:data?.viewBox}]
    })
  },

  /** Load a full template by ID (includes snapshotData for scene loading) */
  async getTemplate(id: string): Promise<TemplateDTO | null> {
    if (id.startsWith('builtin:')) {
      const asset = (await templateApi.listAssets()).find(a=>a.key===id && a.system!==false)
      if (!asset) return null
      id = asset.id
    }
    try {
      const res = await apiClient.get<ApiResponse<TemplateDTO>>(`/templates/${id}`)
      if (!isApiSuccess(res.data)) throw new Error(getApiError(res.data, '模板加载失败'))
      return res.data.data ?? null
    } catch (error) {
      if (!isAxiosError(error)) throw error
      if (error.response?.status === 404) return null
      throw new Error('模板加载失败，请检查网络后重试')
    }
  },

  /** List distinct asset categories available in the template store */
  async listCategories(): Promise<string[]> {
    try {
      const res = await apiClient.get<ApiResponse<TemplateDTO[]>>('/templates')
      const items = res.data.data ?? []
      const cats = new Set(items.map((t) => t.category).filter(Boolean))
      return [...cats]
    } catch {
      return []
    }
  },
}
