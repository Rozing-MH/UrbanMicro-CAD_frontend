import { isAxiosError, type AxiosRequestConfig } from 'axios'
import apiClient, { getApiError, isApiSuccess, type ApiResponse, type PageResponse } from './client'
import type { ProjectDTO, ProjectMeta, ProjectSnapshot, SnapshotInfo } from '@/stores/projectStore'

const MAX_BODY_BYTES = 2_100_000

// 先按实际发送的 UTF-8 JSON 计数，避免超大上传被代理断开时只显示网络错误。
function encodeScene(body: unknown): string {
  const json = JSON.stringify(body)
  if (new TextEncoder().encode(json).byteLength > MAX_BODY_BYTES) {
    throw new Error('请求体过大，不能超过 2100000 字节。请精简工程后重试')
  }
  return json
}

async function request<T>(config: AxiosRequestConfig, fallback: string, requireData = true): Promise<T> {
  try {
    const { data } = await apiClient.request<ApiResponse<T>>(config)
    if (!data || (typeof data.success !== 'boolean' && typeof data.code !== 'number')) {
      throw new Error(fallback)
    }
    if (!isApiSuccess(data)) throw new Error(getApiError(data, fallback))
    if (requireData && data.data == null) {
      throw new Error(fallback)
    }
    return data.data as T
  } catch (err) {
    if (!isAxiosError(err)) throw err
    if (!err.response) throw new Error('无法连接服务器，请检查网络后重试')
    const { status, data } = err.response
    const message = getApiError(data ?? {}, status === 413 ? '请求体过大' : fallback)
    throw new Error(message + '（HTTP ' + status + '）')
  }
}

function unpack<T>(data: T[] | PageResponse<T>) {
  if (Array.isArray(data)) return { items: data, total: data.length }
  const items = data.records ?? data.content ?? data.items
  if (!Array.isArray(items)) throw new Error('服务器返回的列表格式不正确')
  return { items, total: data.total ?? items.length }
}

function snapshotBody(snapshot: ProjectSnapshot) {
  const description = snapshot.meta.description ?? ''
  const chars = JSON.stringify(snapshot.topology).length + JSON.stringify(snapshot.rules).length
  if (chars > 2_000_000) throw new Error('工程快照数据过大，拓扑与规则合计不能超过 2000000 字符')
  return {
    topologyData: snapshot.topology,
    ruleData: snapshot.rules,
    ...(description.length > 200 ? { projectDescription: description } : { description }),
  }
}

function dtoToProjectMeta(dto: ProjectDTO): ProjectMeta {
  return {
    id: dto.id,
    name: dto.name,
    version: dto.version,
    description: dto.description ?? '',
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    ownerId: dto.ownerId,
    thumbnail: dto.thumbnailUrl,
  }
}

function dtoToSnapshot(dto: ProjectDTO): ProjectSnapshot {
  // 历史服务使用 topology / rules，空工程的初始拓扑为 {}。
  const old = dto as Partial<ProjectSnapshot>
  const topology = dto.topologyData === undefined ? old.topology : dto.topologyData
  const rules = dto.ruleData === undefined ? old.rules : dto.ruleData
  if (!topology || !rules) throw new Error('工程缺少拓扑或规则数据')
  return { meta: dtoToProjectMeta(dto), topology, rules, odMatrix: { pairs: rules.odConfig?.pairs ?? [] } }
}

/** 快照摘要 DTO（后端响应结构） */
interface SnapshotInfoDTO {
  id: string
  projectId: string
  version: number
  description: string
  createdAt: string
}

function dtoToSnapshotInfo(dto: SnapshotInfoDTO): SnapshotInfo {
  return {
    id: dto.id,
    projectId: dto.projectId,
    version: dto.version,
    description: dto.description,
    createdAt: dto.createdAt,
  }
}

export const projectApi = {
  async list(page = 1, size = 20) {
    const result = unpack(await request<ProjectDTO[] | PageResponse<ProjectDTO>>(
      { url: '/projects', params: { page, size } }, '工程列表加载失败'))
    return { items: result.items.map(dtoToProjectMeta), total: result.total }
  },

  async get(id: string): Promise<ProjectSnapshot> {
    return dtoToSnapshot(await request({ url: `/projects/${id}` }, '工程加载失败'))
  },

  async create(meta: Partial<ProjectMeta>): Promise<ProjectMeta> {
    const dto = await request<ProjectDTO>({
      method: 'POST', url: '/projects', data: { name: meta.name, description: meta.description ?? '' },
    }, '创建工程失败')
    if (!dto.id) throw new Error('未收到新工程编号')
    return dtoToProjectMeta(dto)
  },

  async save(id: string, snapshot: ProjectSnapshot): Promise<number> {
    const baseVersion = snapshot.meta.version
    if (baseVersion == null || !Number.isSafeInteger(baseVersion) || baseVersion < 1) {
      throw new Error('缺少工程版本，请先另存或导出草稿，再重新打开工程')
    }
    const unconfirmed = '未收到有效的保存确认，请保留草稿并核对服务器版本'
    const saved = await request<ProjectDTO>({
      method: 'PUT', url: `/projects/${id}/snapshot`, data: encodeScene({ ...snapshotBody(snapshot), baseVersion }),
    }, unconfirmed)
    if (saved.id !== id || saved.version !== baseVersion + 1) throw new Error(unconfirmed)
    return saved.version
  },

  async saveAs(id: string, name: string, snapshot: ProjectSnapshot): Promise<ProjectMeta> {
    const dto = await request<ProjectDTO>({
      method: 'POST', url: `/projects/${id}/save-as`, data: encodeScene({ name, snapshot: snapshotBody(snapshot) }),
    }, '另存失败')
    if (typeof dto.id !== 'string' || !dto.id.trim() || dto.id === id || !Number.isSafeInteger(dto.version) || dto.version < 2) {
      throw new Error('未收到独立的工程编号和版本，请保留草稿并核对工程列表')
    }
    return dtoToProjectMeta(dto)
  },

  async delete(id: string): Promise<void> {
    await request({ method: 'DELETE', url: `/projects/${id}` }, '删除工程失败', false)
  },

  async listSnapshots(projectId: string, page = 1, size = 20) {
    const result = unpack(await request<SnapshotInfoDTO[] | PageResponse<SnapshotInfoDTO>>(
      { url: `/projects/${projectId}/snapshots`, params: { page, size } }, '快照列表加载失败'))
    return { items: result.items.map(dtoToSnapshotInfo), total: result.total }
  },

  async getSnapshot(projectId: string, version: number): Promise<ProjectSnapshot> {
    return dtoToSnapshot(await request({ url: `/projects/${projectId}/snapshots/${version}` }, '快照加载失败'))
  },
}
