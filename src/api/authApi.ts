import { isAxiosError } from 'axios'
import apiClient, { acceptSession, expireSession, getApiError, getToken, identityClient, isApiSuccess, requireSession, type ApiResponse } from './client'

export interface LoginRequest {
  username: string
  password: string
}

export interface LoginResponse {
  token: string
  userId: string
  username: string
  role: string
}

export type RegisterRequest = LoginRequest

export const authApi = {
  async login(req: LoginRequest, ownerId?: string): Promise<LoginResponse> {
    if (getToken()) throw new Error('其他窗口已登录，请刷新页面核实账号')
    const res = await identityClient.post<ApiResponse<LoginResponse>>('/auth/login', req)
    if (!isApiSuccess(res.data) || !res.data.data) {
      throw new Error(getApiError(res.data, 'Login failed'))
    }
    if (ownerId && res.data.data.userId !== ownerId) throw new Error('请使用工程原账号登录')
    acceptSession(res.data.data.token, null)
    return res.data.data
  },

  async resume(ownerId: string): Promise<void> {
    const token = getToken()
    if (!token) throw new Error('请重新登录')
    try {
      const { data } = await identityClient.get<ApiResponse<LoginResponse>>('/auth/me', {
        headers: { Authorization: 'Bearer ' + token },
      })
      if (!isApiSuccess(data) || data.data?.userId !== ownerId) {
        throw new Error('当前登录与工程原账号不同，请在其他标签页切回原账号后重试')
      }
      acceptSession(token, token)
    } catch (err) {
      if (isAxiosError(err) && err.response?.status === 401) expireSession(token)
      throw err
    }
  },

  async register(req: RegisterRequest): Promise<void> {
    const res = await identityClient.post<ApiResponse<void>>('/auth/register', req)
    if (!isApiSuccess(res.data)) {
      throw new Error(getApiError(res.data, 'Registration failed'))
    }
  },

  async logout(): Promise<void> {
    const token = requireSession()
    try {
      await apiClient.post('/auth/logout')
    } finally {
      expireSession(token)
    }
  },

  async me(): Promise<LoginResponse | null> {
    try {
      const res = await apiClient.get<ApiResponse<LoginResponse>>('/auth/me')
      return res.data.data ?? null
    } catch {
      return null
    }
  },
}
