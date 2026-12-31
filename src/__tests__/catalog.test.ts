import { describe, it, expect } from 'vitest'
import { SceneSerializer } from '@/domain/scene-serializer'
import { catalogPreview, readCatalogScene, type CatalogScene } from '@/domain/scene-serializer/template-scene'
import { readSceneSettings, checkSceneSettings } from '@/services/sceneSettings'
import { riverInset, riverOutline } from '@/services/river'
import { neighborhood } from '@/services/neighborhood'
import { sectionWidth, type MainLaneCount } from '@/utils/roadProfiles'
import { BUILT_IN_PROFILES } from './systemSections'
import manifest from '../../../Backend/scripts/catalog/assets.json?raw'

const files = import.meta.glob('../../../Backend/scripts/catalog/*-*.json', { query:'?raw', import:'default', eager:true })
const assets = JSON.parse(manifest) as CatalogScene[]
const cases = assets.flatMap(a=>a.counts.map(count=>[a.key,count] as const))

describe('P04-C 系统样例引用',()=>{
  it('系统清单中无重复键，全部变体均登记',()=>{
    expect(new Set(BUILT_IN_PROFILES.map(p=>p.id)).size).toBe(BUILT_IN_PROFILES.length)
    expect(BUILT_IN_PROFILES.length).toBeGreaterThanOrEqual(49)
    expect(cases.length).toBe(Object.keys(files).length)
    for (const profile of BUILT_IN_PROFILES) expect(sectionWidth(profile)).toBe(profile.totalWidth)
  })
  it.each(cases)('%s / %i 车道按引用重建，路段实例互不共享', (key,count:MainLaneCount)=>{
    const file = '../../../Backend/scripts/catalog/'+key.split(':')[1]+'-'+count+'.json'
    const variant = JSON.parse(files[file] as string)
    const data = {...assets.find(a=>a.key===key)!,variants:{[count]:variant}}
    const {network,sceneSettings} = readCatalogScene(data,count,BUILT_IN_PROFILES,new SceneSerializer())
    expect(Boolean(sceneSettings.river)).toBe(key==='builtin:bayi')
    expect(Boolean(sceneSettings.framing)).toBe(['builtin:bayi','builtin:century'].includes(key))
    const copies = [...network.segments.values()].map(s=>s.profile)
    expect(new Set(copies).size).toBe(variant.topologyData.segments.length)
    for (const segment of variant.topologyData.segments) {
      expect(segment).not.toHaveProperty('profile')
      const original = BUILT_IN_PROFILES.find(p=>p.id===segment.profileId)
      const actual = network.segments.get(segment.id)!.profile
      expect(actual).toEqual(original)
      expect(actual).not.toBe(original)
    }
  })
})

describe('U77-C 场景配置独立于内部标识',()=>{
  const read = (asset:CatalogScene)=>readCatalogScene(asset,2,BUILT_IN_PROFILES,new SceneSerializer())
  function bayi():CatalogScene {
    const asset = assets.find(a=>a.key==='builtin:bayi')!
    return {...asset,variants:{2:JSON.parse(files['../../../Backend/scripts/catalog/bayi-2.json'] as string)}}
  }

  it('手绘同形、同名、同断面不推断河道，旧档仅在配置缺失时匹配',()=>{
    const {network,sceneSettings} = read(bayi())
    const roads = network.segments
    expect(readSceneSettings(undefined,roads)).toEqual(sceneSettings)
    expect(readSceneSettings({},roads)).toEqual({})
    const manual = new Map([...roads].map(([id,s])=>[id,{...s,startNodeId:'hand-'+s.startNodeId}]))
    expect(readSceneSettings(undefined,manual)).toEqual({})
    expect(readSceneSettings(sceneSettings,manual)).toEqual(sceneSettings)
    expect(neighborhood(network.nodes.values(),manual.values(),sceneSettings.river))
      .toEqual(neighborhood(network.nodes.values(),roads.values(),sceneSettings.river))
    const bank = roads.get('yanjiang')!
    const legacy = new Map([[bank.id,{...bank,profile:{...bank.profile,id:'bayi-bank'}}]])
    expect(readSceneSettings(undefined,legacy)).toEqual(sceneSettings)
    expect(readSceneSettings(sceneSettings,new Map())).toEqual(sceneSettings)
  })

  it('新配置优先于旧标志，预览和实例使用同一参考系与独立岸线',()=>{
    const asset = bayi()
    asset.sceneSettings = {}
    expect(catalogPreview(asset,BUILT_IN_PROFILES).river).toBeUndefined()
    expect(read(asset).sceneSettings).toEqual({})
    asset.key='other'
    asset.river=false
    asset.sceneSettings = {river:{name:'小溪',origin:[10,20],axis:[0,5],previewRange:[0,10],
      sections:[[0,1,4],[10,2,5]]}}
    const river = read(asset).sceneSettings.river!
    expect(riverInset(river,{x:7,y:20})).toBe(1)
    expect(riverOutline(river).split(' ')[0]).toBe('9,20')
    expect(catalogPreview(asset,BUILT_IN_PROFILES).river).toBe(riverOutline(river))
    river.sections[0][1]=-100
    expect(read(asset).sceneSettings.river!.sections[0][1]).toBe(1)
  })

  it('文件不能保留目录引用、退化参考系、倒置岸线或不合法视角',()=>{
    const river = read(bayi()).sceneSettings.river!
    for (const sections of ['SYSTEM_CONFIG',[],[[0,1,2],[0,2,3]],[[0,1,2],[1,3,3]],
      [[0,1,2],[1,2,100001]],Array.from({length:65},(_,i)=>[i,1,2])]) {
      expect(()=>checkSceneSettings({river:{...river,sections:sections as typeof river.sections}})).toThrow()
    }
    expect(()=>checkSceneSettings({river:{...river,axis:[0,0]}})).toThrow()
    expect(()=>checkSceneSettings({framing:{phi:0,padding:1}})).toThrow()
  })
})
