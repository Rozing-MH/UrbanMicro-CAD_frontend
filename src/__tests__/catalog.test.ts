import { describe, it, expect } from 'vitest'
import { SceneSerializer } from '@/domain/scene-serializer'
import { readCatalogScene, type CatalogScene } from '@/domain/scene-serializer/template-scene'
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
    const data = {key,counts:[count],variants:{[count]:variant}}
    const {network} = readCatalogScene(data,count,BUILT_IN_PROFILES,new SceneSerializer())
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
