import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { checkSession, sessionGeneration, sessionLocked } from '@/api/client'
import { templateApi, type AssetSummary, type TemplateDTO } from '@/api/templateApi'
import { installSystemCatalog } from '@/services/systemCatalog'
import { catalogCounts, type CatalogScene } from '@/domain/scene-serializer/template-scene'

async function fetchSystemCatalog() {
  let skipped: string[] = []
  const [profiles,settings] = await Promise.all([
    templateApi.listSystemSections(names=>{ skipped = names }),
    templateApi.settings(),
  ])
  return {profiles,settings,skipped}
}

type Directory = Awaited<ReturnType<typeof fetchSystemCatalog>> & {
  version: string | null
  session: number
  assets?: Promise<AssetSummary[]>
  details: Map<string,Promise<TemplateDTO>>
}

function isCurrent(session:number) {
  checkSession()
  return !sessionLocked.value && session===sessionGeneration.value
}

function assertCurrentSession(session:number) {
  if (!isCurrent(session)) throw new Error('登录状态已变化，请重试')
}

// 限定在当前编辑器。预览和实例化共享原始 DTO，工程及历史只接收反序列化后的副本。
export const useCatalogStore = defineStore('catalog', () => {
  const directory = shallowRef<Directory>()
  let generation = 0

  function close() {
    generation++
    directory.value = undefined
  }

  async function open(version?:string) {
    const request = ++generation
    const session = sessionGeneration.value
    // 部分旧服务把未映射路径返回为 500。首次探测失败只允许无缓存读取。
    const revision = version ?? await templateApi.catalogVersion().catch(error=>{
      if (directory.value?.version) throw error
      return null
    })
    const data = await fetchSystemCatalog()
    if (revision && revision !== await templateApi.catalogVersion()) throw new Error('目录更新中，请重试')
    assertCurrentSession(session)
    if (request !== generation) throw new Error('目录已切换')
    installSystemCatalog(data.profiles,data.settings)
    directory.value = {...data,version:revision,session,details:new Map()}
    return directory.value
  }

  function list(dir:Directory) {
    assertCurrentSession(dir.session)
    return dir.assets ??= templateApi.listAssets().catch(error=>{
      dir.assets = undefined
      throw error
    })
  }

  function detail(dir:Directory, asset:AssetSummary) {
    assertCurrentSession(dir.session)
    const cached = dir.details.get(asset.id)
    if (cached) return cached
    const task = templateApi.getTemplate(asset.id).then(async template=>{
      assertCurrentSession(dir.session)
      if (!template || template.id!==asset.id) throw new Error('模板不存在或标识不匹配')
      const scene = template.snapshotData as CatalogScene | undefined
      const counts = catalogCounts(scene?.counts)
      if (asset.counts && (!scene?.variants || scene.key!==asset.key ||
        !asset.counts.length || !asset.counts.every(n=>counts.includes(n) && scene.variants[n]))) {
        throw new Error('样例摘要与详情不一致，请检查目录后重试')
      }
      // 预览和点击可能共用尚未完成的请求，复查通过后才能交付详情。
      if (dir.version) {
        const version = await templateApi.catalogVersion()
        assertCurrentSession(dir.session)
        if (version !== dir.version) throw new Error('目录更新中，请重试')
      }
      return template
    }).catch(error=>{
      dir.details.delete(asset.id)
      throw error
    })
    if (dir.version && asset.counts && asset.system===true) dir.details.set(asset.id,task)
    return task
  }

  async function sample(id:string, count?:number) {
    let dir = directory.value
    const session = sessionGeneration.value
    if (dir?.version) {
      const version = await templateApi.catalogVersion()
      assertCurrentSession(session)
      if (directory.value!==dir) throw new Error('目录已切换，请重试')
      if (!version) throw new Error('无法确认目录版本，请刷新重试')
      if (dir.session!==session || dir.version!==version) dir = await open(version)
      const asset = (await list(dir)).find(a=>a.id===id ||
        (id.startsWith('builtin:') && a.key===id && a.system!==false))
      if (!asset) throw new Error('模板不存在')
      if (asset.counts && (!asset.counts.length || (count!==undefined && !asset.counts.includes(count)))) {
        throw new Error('样例没有可用的所选主线车道数，请重新选择')
      }
      const template = await detail(dir,asset)
      return {template, profiles:dir.profiles, current:()=>directory.value===dir && isCurrent(session)}
    }

    // 无版本的服务不能保证目录未变化，仍逐次读取，旧场景不需要系统断面。
    const template = await templateApi.getTemplate(id)
    if (!template) throw new Error('模板不存在')
    const profiles = (template.snapshotData as CatalogScene | undefined)?.variants
      ? await templateApi.listSystemSections() : []
    return {template, profiles, current:()=>directory.value===dir && isCurrent(session)}
  }

  return {directory,open,close,list,detail,sample}
})
