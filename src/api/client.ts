import axios, { AxiosError, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios'
import { ref } from 'vue'

const TOKEN_KEY = 'urbanmicro_jwt'
const MAX_BODY_BYTES = 2_100_000

// 与 RequestBodySizeFilter 一致。超过时避免代理在上传途中断开连接。
export function exceedsBodyLimit(json: string): boolean {
  return json.length > MAX_BODY_BYTES || new TextEncoder().encode(json).byteLength > MAX_BODY_BYTES
}

export interface ApiResponse<T> {
  success?: boolean
  code?: number
  message?: string
  data?: T
  error?: string
  meta?: {
    total: number
    page: number
    limit: number
  }
}

export interface PageResponse<T> {
  records?: T[]
  content?: T[]
  items?: T[]
  total: number
  page?: number
  size?: number
  limit?: number
}

export function isApiSuccess<T>(res: ApiResponse<T>): boolean {
  if (typeof res.success === 'boolean') return res.success
  if (typeof res.code === 'number') return res.code >= 200 && res.code < 300
  return true
}

export function getApiError<T>(res: ApiResponse<T>, fallback: string): string {
  return res.error || res.message || fallback
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

// 页面只使用打开时的会话。其他标签页的令牌须核对归属后才能接管编辑器。
let pageToken = getToken()
let sessionRequests = new WeakSet<InternalAxiosRequestConfig>()
// 即使重新接受同一令牌，也要丢弃旧会话的目录和在途结果。
export const sessionGeneration = ref(0)
export const sessionLocked = ref(false)
export const hasSharedLogin = ref(Boolean(pageToken))

export function checkSession(): void {
  const current = getToken()
  hasSharedLogin.value = Boolean(current)
  if (pageToken !== current) sessionLocked.value = true
}

export function acceptSession(token: string, expected: string | null): void {
  if (!token || getToken() !== expected) throw new Error('登录状态已变化，请重试')
  if (token !== expected) localStorage.setItem(TOKEN_KEY, token)
  // 即使切回相同令牌，也不能把解锁前的响应当成新会话的保存确认。
  sessionRequests = new WeakSet()
  sessionGeneration.value++
  pageToken = token
  hasSharedLogin.value = true
  sessionLocked.value = false
}

export function expireSession(token: string | null): void {
  if (token && token === getToken()) localStorage.removeItem(TOKEN_KEY)
  checkSession()
}

const options = {
  baseURL: '/api',
  timeout: 30000,
  headers: { 'Content-Type': 'application/json' },
}
// 登录、注册、锁屏身份核实独立发起，不附带旧令牌，不自动改变共享登录。
export const identityClient = axios.create(options)
const apiClient: AxiosInstance = axios.create(options)

export function requireSession(config?: InternalAxiosRequestConfig): string {
  checkSession()
  if (sessionLocked.value || !pageToken || (config && !sessionRequests.has(config))) {
    throw new Error('登录状态已变化，请核实账号后重试')
  }
  return pageToken
}

apiClient.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    config.headers.Authorization = `Bearer ${requireSession()}`
    sessionRequests.add(config)
    return config
  },
  (error: AxiosError) => Promise.reject(error),
)

apiClient.interceptors.response.use(
  (response) => {
    requireSession(response.config)
    if (response.status === 401) expireSession(pageToken)
    return response
  },
  (error: AxiosError) => {
    if (error.config) {
      requireSession(error.config)
      if (error.response?.status === 401) expireSession(pageToken)
    }
    return Promise.reject(error)
  },
)

export default apiClient
