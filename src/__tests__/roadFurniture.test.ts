import * as THREE from 'three'
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { useRoadFurniture } from '@/composables/useRoadFurniture'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { roadSections } from '@/services/roadElevation'
import type { RoadSegment } from '@/types/road-network'
import { BUILT_IN_PROFILES, DEFAULT_PROFILE } from '@/utils/roadProfiles'
import { pierStations, sectionBands, sweepBand } from '@/utils/roadFurniture'
import { stopLine } from '@/utils/junctionMarkings'
import { buildMarkingGeometries } from '@/utils/roadMarkings'

function sample(): RoadSegment {
  return {
    id:'s', startNodeId:'a', endNodeId:'b', length:90, isCurved:false,
    centerLine:[{x:0,y:0},{x:90,y:0}], profile:structuredClone(BUILT_IN_PROFILES[1]),
    elevation:{startZ:2,endZ:8,mode:'BRIDGE'},
  }
}

describe('G04 道路断面与构件', () => {
  it('不等宽人行道与路缘共享边界，隔离带位于换向点', () => {
    const road = sample()
    road.profile.lanes.shift()
    road.profile.sidewalk.rightWidth = 1
    road.profile.totalWidth = 15
    const bands = sectionBands(road)
    const edges = bands.slice(0,5).map(({lo,hi})=>[lo,hi])
    expect(edges).toEqual([[-5.68,-5.5],[-7.5,-5.68],[6.5,6.68],[6.68,7.5],[-2,-.5]])
    const markings = buildMarkingGeometries(road.centerLine,road.profile)
    for (const {geometry} of markings) {
      const p = geometry.getAttribute('position')
      for (let i=0; i<p.count; i++) {
        const d = p.getZ(i)
        expect(d >= -5.5 && d <= 6.5 && (d <= -2 || d >= -.5)).toBe(true)
      }
      geometry.dispose()
    }
  })

  it('单侧无步道，另一侧无路缘，旧总宽不外扩', () => {
    const road = sample()
    road.profile = {...DEFAULT_PROFILE,sidewalk:{leftWidth:0,rightWidth:1,hasCurb:false},totalWidth:8}
    const bands = sectionBands(road)
    expect(bands.filter(b=>b.name==='curb')).toHaveLength(0)
    expect(bands.filter(b=>b.name==='sidewalk')).toMatchObject([{lo:3,hi:4}])
    road.profile = {...DEFAULT_PROFILE,totalWidth:8}
    expect(sectionBands(road).filter(b=>b.name==='sidewalk').map(b=>[b.lo,b.hi])).toEqual([[-4,-3.68],[3.68,4]])
  })

  it.each(['GRASS','CONCRETE','PAINTED','BARRIER'] as const)('曲坡上的 %s 隔离带沿里程抬升并封端', type => {
    const road = sample()
    road.profile.median.type = type
    const sections = roadSections([{x:0,y:0},{x:30,y:0},{x:88,y:12}],road.elevation)
    const band = sectionBands(road).find(b=>b.name==='median:'+type)!
    const geometry = sweepBand(sections,band)
    const {position,normal} = geometry.attributes
    expect(geometry.index!.count).toBe(48)
    for (const [i,s] of sections.entries()) {
      const j = i===0 ? 8 : i===1 ? 9 : 21
      expect(position.getX(j)).toBeCloseTo(s.x+s.nx*.75,5)
      expect(position.getZ(j)).toBeCloseTo(s.y+s.ny*.75,5)
      expect(position.getY(j)).toBeCloseTo(s.z+band.top,5)
      expect(normal.getY(j)).toBeGreaterThan(.9)
    }
    geometry.dispose()
  })

  it('桥墩避开地面道路，短段和低净空不放置', () => {
    const road = sample()
    const ground = {...sample(),id:'lower',centerLine:[{x:45,y:-50},{x:45,y:50}],elevation:{startZ:0,endZ:0,mode:'GROUND' as const}}
    const roads = new Map([[road.id,road],[ground.id,ground]])
    const stations = () => pierStations(road,roadSections(road.centerLine,road.elevation),roads,30).map(s=>s.x)
    expect(stations()).toEqual([15,75])
    road.elevation.startZ = road.elevation.endZ = 1
    expect(stations()).toEqual([])
    road.elevation.startZ = road.elevation.endZ = 10
    road.centerLine[1].x = 6
    expect(stations()).toEqual([])
  })

  it('双端停止线只覆盖各自入口，坡面高度使用切口后里程', () => {
    const road = sample()
    const sections = roadSections(road.centerLine,road.elevation)
    for (const start of [true,false]) {
      const geometry = stopLine(road,sections,start)!
      const p = geometry.getAttribute('position')
      expect(p.count).toBe(8)
      for (let i=0;i<p.count;i++) {
        expect(p.getZ(i)*(start ? 1 : -1)).toBeGreaterThan(.75)
        expect(p.getY(i)).toBeCloseTo(2+p.getX(i)/15+.034,5)
      }
      geometry.dispose()
    }
    for (const lane of road.profile.lanes) lane.direction = 'FORWARD'
    expect(stopLine(road,sections,true)).toBeUndefined()
  })
})

describe('G04 桥墩资产生命周期', () => {
  afterEach(() => { vi.restoreAllMocks() })

  function mount() {
    const furniture = useRoadFurniture()
    const scene = new THREE.Scene()
    const road = sample()
    const sections = roadSections(road.centerLine,road.elevation)
    const rebuild = () => furniture.rebuild(scene,road,sections,new Map([[road.id,road]]))
    rebuild()
    return {furniture, scene, road, rebuild}
  }

  it('模型加载失败后复用替代几何，删除路段时保留共享资源，卸载时只释放一次', async () => {
    vi.spyOn(console,'warn').mockImplementation(()=>{})
    const load = vi.spyOn(GLTFLoader.prototype,'loadAsync').mockRejectedValue(new Error('404'))
    const {furniture,scene,road,rebuild} = mount()
    await vi.waitFor(() => expect(scene.getObjectByName('pier')?.children.length).toBe(1))
    const getPier = () => scene.getObjectByName('pier')!.children[0].children[0] as THREE.Mesh
    const geometry = getPier().geometry
    const dispose = vi.spyOn(geometry,'dispose')
    expect(geometry.type).toBe('CylinderGeometry')
    furniture.remove(road.id)
    expect(scene.children).toHaveLength(0)
    expect(dispose).not.toHaveBeenCalled()
    rebuild()
    expect(getPier().geometry).toBe(geometry)
    expect(load).toHaveBeenCalledTimes(1)
    furniture.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('卸载后到达的模型不重新挂载，重复材质、纹理和几何只释放一次', async () => {
    const asset = new THREE.Group()
    const map = new THREE.Texture()
    const material = new THREE.MeshStandardMaterial({map})
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(),material)
    asset.add(mesh,mesh.clone())
    const releases = [map,material,mesh.geometry].map(r=>vi.spyOn(r,'dispose'))
    vi.spyOn(GLTFLoader.prototype,'loadAsync').mockResolvedValue({scene:asset} as GLTF)
    const {scene,furniture} = mount()
    furniture.dispose()
    await vi.waitFor(() => { for (const dispose of releases) expect(dispose).toHaveBeenCalledTimes(1) })
    expect(scene.children).toHaveLength(0)
  })
})
