import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authApi } from '@/api/authApi'
import apiClient, { acceptSession, checkSession, getToken, identityClient, sessionLocked } from '@/api/client'

describe('U77-B 账号切换', () => {
  beforeEach(() => {
    localStorage.removeItem('urbanmicro_jwt')
    acceptSession('first', null)
  })

  afterEach(() => {
    localStorage.removeItem('urbanmicro_jwt')
    vi.restoreAllMocks()
  })

  it('换号后旧页面不能使用新令牌退出或发送写请求', async () => {
    const adapter = vi.fn()
    localStorage.setItem('urbanmicro_jwt', 'second')
    await expect(authApi.logout()).rejects.toThrow('登录状态已变化')
    await expect(apiClient.post('/projects', {}, { adapter })).rejects.toThrow('登录状态已变化')
    expect(adapter).not.toHaveBeenCalled()
    expect(getToken()).toBe('second')
    expect(sessionLocked.value).toBe(true)
  })

  it('退出响应迟到时不清除新会话', async () => {
    const response = Promise.withResolvers<never>()
    vi.spyOn(apiClient, 'post').mockReturnValue(response.promise)
    const pending = authApi.logout()
    localStorage.setItem('urbanmicro_jwt', 'second')
    response.reject(new Error('timeout'))
    await expect(pending).rejects.toThrow('timeout')
    expect(getToken()).toBe('second')
  })

  it('原账号身份核实期间再次换号不能解锁', async () => {
    localStorage.setItem('urbanmicro_jwt', 'renewed')
    checkSession()
    vi.spyOn(identityClient, 'get').mockResolvedValue({ data: { code: 200, data: { userId: '1' } } })
    const pending = authApi.resume('1')
    localStorage.setItem('urbanmicro_jwt', 'second')
    await expect(pending).rejects.toThrow('登录状态已变化')
    expect(getToken()).toBe('second')
    expect(sessionLocked.value).toBe(true)
  })

  it('重新登录响应不能覆盖另一标签页先完成的登录', async () => {
    localStorage.removeItem('urbanmicro_jwt')
    checkSession()
    vi.spyOn(identityClient, 'post').mockResolvedValue({ data: { code: 200, data: { userId: '1', token: 'renewed' } } })
    const pending = authApi.login({ username: 'owner', password: 'fixture' }, '1')
    localStorage.setItem('urbanmicro_jwt', 'second')
    await expect(pending).rejects.toThrow('登录状态已变化')
    expect(getToken()).toBe('second')
    expect(sessionLocked.value).toBe(true)
  })
})
