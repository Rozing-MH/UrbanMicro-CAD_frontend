import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { acceptSession } from '@/api/client'
import { templateApi, type TemplateDTO } from '@/api/templateApi'
import { useCatalogStore } from '@/stores/catalogStore'
import { installSystemCatalog } from '@/services/systemCatalog'
import { roadEditing, slopeLimit } from '@/services/roadEditing'
import { adjustElevation, estimateRoadCost, rampElevationMode } from '@/services/drawingInteractionService'
import { DEFAULT_PROFILE, getProfileById, registerCrossSectionProfiles } from '@/utils/roadProfiles'
import { catalogCounts, readCatalogScene, type CatalogScene } from '@/domain/scene-serializer/template-scene'
import { rebuildTopology } from '@/domain/scene-serializer/rebuild-topology'
import type { TopologyData } from '@/types/road-network'
import { SceneSerializer } from '@/domain/scene-serializer'
import { BUILT_IN_PROFILES } from './systemSections'
import defaults from '../../../Backend/scripts/catalog/defaults.json?raw'

const settings = JSON.parse(defaults)
const asset = {id:'a',name:'目录',key:'builtin:test',category:'CUSTOM',system:true,counts:[8],thumbnail:''}
const data = {key:asset.key,counts:[8],variants:{8:{topologyData:{nodes:[],segments:[]},ruleData:{ruleSets:[]}}}}
const template = {...asset,snapshotData:data}

beforeEach(()=>{
  setActivePinia(createPinia())
  acceptSession('first',null)
  vi.spyOn(templateApi,'catalogVersion').mockResolvedValue('v1')
  vi.spyOn(templateApi,'listSystemSections').mockResolvedValue(BUILT_IN_PROFILES)
  vi.spyOn(templateApi,'settings').mockResolvedValue(settings)
  vi.spyOn(templateApi,'listAssets').mockResolvedValue([asset])
  vi.spyOn(templateApi,'getTemplate').mockResolvedValue(template)
})

afterEach(()=>{
  localStorage.removeItem('urbanmicro_jwt')
  installSystemCatalog(BUILT_IN_PROFILES,settings)
  vi.restoreAllMocks()
})

it('D114 编辑预设按整组切换，损坏时不替换目录，缺字段的旧目录复原旧工具行为',()=>{
  const road = {...settings.roadEditing, costPerLaneMeter:10, minSegmentLength:12, maxJunctionArms:4,
    groundMaxOffset:2.5, bridgeMinClearance:6, tunnelMinCover:3, slopeLimits:{GROUND:3,BRIDGE:7,TUNNEL:4}}
  installSystemCatalog(BUILT_IN_PROFILES,{...settings,roadEditing:road})
  expect(estimateRoadCost(10,DEFAULT_PROFILE)).toBe(200)
  expect(adjustElevation(2,'GROUND',1)).toBe(2.5)
  expect(adjustElevation(0,'BRIDGE',0)).toBe(6)
  expect(adjustElevation(0,'TUNNEL',0)).toBe(-3)
  expect(rampElevationMode('GROUND',5,-2)).toBe('GROUND')
  expect(slopeLimit('ANARCHY')).toBe(Infinity)
  for (const roadEditing of [null,{}, {...road,maxJunctionArms:3.2}, {...road,minSegmentLength:0},
    {...road,groundMaxOffset:NaN}, {...road,costPerLaneMeter:-1}, {...road,slopeLimits:{GROUND:3}}]) {
    expect(()=>installSystemCatalog(BUILT_IN_PROFILES,{...settings,defaultProfileId:'bridge-4',roadEditing})).toThrow(/道路编辑/)
    expect(DEFAULT_PROFILE.id).toBe('default-2lane')
    expect(slopeLimit('BRIDGE')).toBe(7)
  }
  installSystemCatalog(BUILT_IN_PROFILES,{...settings,roadEditing:undefined})
  expect(roadEditing.minSegmentLength).toBe(5)
  expect(slopeLimit('BRIDGE')).toBe(8)
})

it('D113 只在缺少默认键时读旧协议，个人同名标识不覆盖系统断面',()=>{
  installSystemCatalog(BUILT_IN_PROFILES,{...settings,defaultProfileId:'bridge-4'})
  expect(DEFAULT_PROFILE.id).toBe('bridge-4')
  registerCrossSectionProfiles([{...DEFAULT_PROFILE,name:'个人'}])
  expect(getProfileById('bridge-4')).toBe(DEFAULT_PROFILE)
  const old = {nodes:[],lanes:[],segments:[{id:'s',startNodeId:'a',endNodeId:'b',centerLine:[{x:0,y:0},{x:40,y:0}]}]}
  const restored = rebuildTopology(old as unknown as TopologyData).segments.get('s')!
  expect(restored.profile.id).toBe('default-2lane')
  expect(restored.profile).not.toBe(getProfileById('default-2lane'))
  expect(old.segments[0]).not.toHaveProperty('profile')
  for (const defaultProfileId of [null,'','不存在']) {
    expect(()=>installSystemCatalog(BUILT_IN_PROFILES,{...settings,defaultProfileId})).toThrow(/默认横断面/)
    expect(DEFAULT_PROFILE.id).toBe('bridge-4')
  }
  installSystemCatalog(BUILT_IN_PROFILES,{...settings,defaultProfileId:undefined})
  expect(DEFAULT_PROFILE.id).toBe('default-2lane')
})

it('D113 仅按声明选变体，未指定时使用首个合法值，不能擅自回退 2',()=>{
  expect(catalogCounts([null,8,8,0,1.2,-1,'2',4])).toEqual([8,4])
  expect(catalogCounts('8')).toEqual([])
  const read = (counts:number[], count?:number)=>readCatalogScene(
    {...data,counts} as unknown as CatalogScene,count,BUILT_IN_PROFILES,new SceneSerializer())
  expect(read([8]).network.segments.size).toBe(0)
  expect(read([4,8]).network.segments.size).toBe(0)
  expect(()=>read([4,8],4)).toThrow(/缺少/)
  expect(()=>read([8],2)).toThrow(/主线/)
  expect(()=>read([],8)).toThrow(/主线/)
  expect(()=>read([4])).toThrow(/缺少/)
})

it('D113 预览在途和重复加载按 UUID 合并，改库与换号失效',async()=>{
  const catalog = useCatalogStore()
  const dir = await catalog.open()
  const pending = Promise.withResolvers<TemplateDTO>()
  vi.mocked(templateApi.getTemplate).mockReturnValueOnce(pending.promise)
  const preview = catalog.detail(dir,asset)
  const click = catalog.sample(asset.key,8)
  pending.resolve(template)
  const first = await click
  expect(first.template).toBe(await preview)
  expect((await catalog.sample(asset.id)).template).toBe(first.template)
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(1)
  expect(templateApi.listSystemSections).toHaveBeenCalledTimes(1)
  vi.mocked(templateApi.catalogVersion).mockResolvedValue('v2')
  const updated = await catalog.sample(asset.id)
  expect(first.current()).toBe(false)
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(2)
  acceptSession('second','first')
  expect(updated.current()).toBe(false)
  await catalog.sample(asset.id)
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(3)
  expect(templateApi.listSystemSections).toHaveBeenCalledTimes(3)
  catalog.close()
  expect(catalog.directory).toBeUndefined()
})

it('D120 预览与加载共享在途详情时，目录变更必须同时阻止两者并允许重试',async()=>{
  const catalog = useCatalogStore()
  const dir = await catalog.open()
  const pending = Promise.withResolvers<TemplateDTO>()
  vi.mocked(templateApi.getTemplate).mockReturnValueOnce(pending.promise)
  const preview = catalog.detail(dir,asset)
  // 首次应用检查仍为 v1，详情返回时才读到 v2。
  vi.mocked(templateApi.catalogVersion).mockResolvedValueOnce('v1').mockResolvedValue('v2')
  const result = Promise.allSettled([preview,catalog.sample(asset.id)])
  pending.resolve(template)
  expect((await result).map(r=>r.status==='rejected' ? r.reason.message : '成功'))
    .toEqual(['目录更新中，请重试','目录更新中，请重试'])
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(1)
  await expect(catalog.sample(asset.id)).resolves.toMatchObject({template})
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(2)
})

it('D120 详情返回后版本探测失败，重试重新读取详情',async()=>{
  const catalog = useCatalogStore()
  await catalog.open()
  vi.mocked(templateApi.catalogVersion).mockResolvedValueOnce('v1').mockRejectedValueOnce(Error('读版本失败'))
  await expect(catalog.sample(asset.id)).rejects.toThrow('读版本失败')
  await expect(catalog.sample(asset.id)).resolves.toMatchObject({template})
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(2)
})

it('D113 错配、网络失败和缺项不会缓存为成功结果，版本检查失败不读旧缓存',async()=>{
  const catalog = useCatalogStore()
  await catalog.open()
  vi.mocked(templateApi.getTemplate).mockRejectedValueOnce(Error('断网'))
    .mockResolvedValueOnce({...template,snapshotData:{...data,counts:[2]}})
  await expect(catalog.sample(asset.id,2)).rejects.toThrow(/重新选择/)
  await expect(catalog.sample(asset.id)).rejects.toThrow('断网')
  await expect(catalog.sample(asset.id)).rejects.toThrow(/不一致/)
  await expect(catalog.sample(asset.id)).resolves.toMatchObject({template})
  vi.mocked(templateApi.catalogVersion).mockRejectedValueOnce(Error('读版本失败'))
  await expect(catalog.sample(asset.id)).rejects.toThrow('读版本失败')
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(3)
})

it('D113 无版本的旧服务每次重读，个人场景不复用详情',async()=>{
  const catalog = useCatalogStore()
  vi.mocked(templateApi.catalogVersion).mockResolvedValueOnce(null)
  await catalog.open()
  await catalog.sample(asset.id)
  await catalog.sample(asset.id)
  expect(templateApi.listSystemSections).toHaveBeenCalledTimes(3)
  vi.mocked(templateApi.listAssets).mockResolvedValue([{...asset,system:false}])
  await catalog.open()
  await expect(catalog.sample(asset.key)).rejects.toThrow(/不存在/)
  await catalog.sample(asset.id)
  await catalog.sample(asset.id)
  expect(templateApi.getTemplate).toHaveBeenCalledTimes(4)
})
