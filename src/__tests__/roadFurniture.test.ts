import * as THREE from 'three'
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { useRoadFurniture } from '@/composables/useRoadFurniture'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cutAt, roadSections } from '@/services/roadElevation'
import { clippedSections, junctionLayout, junctionSurface } from '@/services/junctionGeometry'
import type { RoadNode, RoadSegment } from '@/types/road-network'
import { BUILT_IN_PROFILES } from './systemSections'
import { readSection } from '@/services/legacySection'
import { DEFAULT_PROFILE, isRampProfile, validSectionCapabilities } from '@/utils/roadProfiles'
import { pierStations, sectionBands, sweepBand } from '@/utils/roadFurniture'
import { junctionDividers, medianShift, stopLine } from '@/utils/junctionMarkings'
import { buildMarkingGeometries } from '@/utils/roadMarkings'
import { readCatalogScene } from '@/domain/scene-serializer/template-scene'
import deck2 from '../../../Backend/scripts/catalog/viaduct-2.json?raw'
import deck4 from '../../../Backend/scripts/catalog/viaduct-4.json?raw'
import deck6 from '../../../Backend/scripts/catalog/viaduct-6.json?raw'
import { SceneSerializer } from '@/domain/scene-serializer'

afterEach(() => { vi.restoreAllMocks() })

function sample(): RoadSegment {
  return {
    id:'s', startNodeId:'a', endNodeId:'b', length:90, isCurved:false,
    centerLine:[{x:0,y:0},{x:90,y:0}], profile:structuredClone(BUILT_IN_PROFILES[1]),
    elevation:{startZ:2,endZ:8,mode:'BRIDGE'},
  }
}

describe('G04 道路断面与构件', () => {
  it('U77-C 旧断面只在读取副本时补缺，显式关闭优先',()=>{
    for (const id of ['ramp-1lane','ramp-2lane']) {
      const old={...DEFAULT_PROFILE,id}
      expect(isRampProfile(old)).toBe(false)
      expect(isRampProfile(readSection(old))).toBe(true)
      expect(isRampProfile(readSection({...old,ramp:false}))).toBe(false)
      expect(old.ramp).toBeUndefined()
    }
    for (const id of ['viaduct-deck-2','viaduct-deck-4','viaduct-deck-6']) {
      expect(readSection({...DEFAULT_PROFILE,id}).furniture).toBe('VIADUCT')
      expect(readSection({...DEFAULT_PROFILE,id,furniture:'NONE'}).furniture).toBe('NONE')
    }
    expect(readSection({...DEFAULT_PROFILE,id:'viaduct-deck-personal'}).furniture).toBeUndefined()
    const profile=BUILT_IN_PROFILES.find(p=>p.id==='viaduct-approach')!
    const old={...profile,junctionGuides:undefined}
    expect(readSection(old)).toEqual(profile)
    expect(old.junctionGuides).toBeUndefined()
    for (const dividers of [[-1],[4],[1,0],[1,1],[1.5]]) {
      expect(validSectionCapabilities({...profile,junctionGuides:{atStart:true,dividers}})).toBe(false)
    }
  })

  it('U77-C 等宽同材质分隔带换名仍顺接，异材质不相连',()=>{
    const a=sample(), b=sample()
    a.profile.median=b.profile.median={type:'GRASS',width:1.5}
    b.id='next'
    b.profile.id='personal'
    b.startNodeId='b'
    b.endNodeId='c'
    b.centerLine=[{x:90,y:0},{x:180,y:0}]
    b.elevation={startZ:8,endZ:14,mode:'BRIDGE'}
    const roads=new Map([[a.id,a],[b.id,b]])
    const node:RoadNode={id:'b',position:{x:90,y:0},elevation:8,controlMode:'NONE',
      connectedSegmentIds:[a.id,b.id],polygonVertices:[]}
    const layout=junctionLayout(node,roads)!
    expect(medianShift(layout,roads)?.shift).toBeCloseTo(0)
    b.profile.median={type:'CONCRETE',width:1.5}
    expect(medianShift(layout,roads)).toBeUndefined()
  })

  it('U77-C 同形路口沿用断面配置，个人副本换名不改变导向线',()=>{
    const {nodes,segments}=readCatalogScene({key:'viaduct',counts:[4],variants:{4:JSON.parse(deck4)}},
      4,BUILT_IN_PROFILES,new SceneSerializer()).network
    const node=nodes.get('n1')!
    const layout=junctionLayout(node,segments)!
    const mesh=junctionSurface(node,layout)!
    const surface=new THREE.BufferGeometry()
    surface.setAttribute('position',new THREE.BufferAttribute(mesh.positions,3))
    surface.setIndex(new THREE.BufferAttribute(mesh.indices,1))
    const guides=()=>{
      const {white}=junctionDividers(layout,surface,segments,()=>undefined)
      const points=white!.getAttribute('position').array
      white!.dispose()
      return points
    }
    const original=guides()
    expect(original.length).toBeGreaterThan(0)
    for (const id of ['under_e','under_w']) {
      const road=segments.get(id)!
      road.profile={...road.profile,id:'personal-'+id}
    }
    const copy=guides()
    expect(copy.length).toBe(original.length)
    expect(copy).toEqual(original)
    const west=segments.get('under_w')!.profile
    west.junctionGuides={atStart:true,dividers:[]}
    expect(guides().length).toBeLessThan(original.length)
    west.id='viaduct-approach'
    expect(readSection(west).junctionGuides?.dividers).toEqual([])
    surface.dispose()
  })

  it('U77-C 同形桥面换名后按设施配置保留盖梁',()=>{
    vi.spyOn(GLTFLoader.prototype,'loadAsync').mockResolvedValue({scene:new THREE.Group()} as GLTF)
    const scene=new THREE.Scene(), furniture=useRoadFurniture()
    const deck=sample()
    deck.elevation.startZ=8
    const caps=(id:string)=>{
      deck.profile={...deck.profile,id,furniture:'VIADUCT'}
      furniture.rebuild(scene,deck,roadSections(deck.centerLine,deck.elevation),new Map())
      return scene.getObjectByName('section:s')!.children.filter(o=>o.name==='pier-cap').length
    }
    const original=caps('viaduct-deck-4')
    expect(original).toBeGreaterThan(0)
    expect(caps('personal-deck')).toBe(original)
    deck.furniture='NONE'
    expect(caps('viaduct-deck-4')).toBe(0)
    deck.furniture='VIADUCT'
    deck.elevation.mode='GROUND'
    expect(caps('personal-deck')).toBe(0)
    furniture.dispose()
  })

  it.each([2,4,6] as const)('U20 U23 %i 车道高架两侧五进三出，匝道避开主梁，跨越辅路时保留高差', count=>{
    const {nodes,segments} = readCatalogScene({key:'viaduct',counts:[count],
      variants:{[count]:JSON.parse(({2:deck2,4:deck4,6:deck6})[count])}},count,BUILT_IN_PROFILES,new SceneSerializer()).network
    const cuts = new Map([...nodes].map(([id,node])=>[id,junctionLayout(node,segments)]))
    const half = segments.get('viaduct')!.profile.totalWidth/2
    const street = segments.get('low_e')!.profile.totalWidth/2
    for (const side of ['e','w']) {
      const shift = medianShift(cuts.get('widen_'+side)!,segments)!
      expect(Math.abs(shift.at(1))).toBeCloseTo(3.5)
      expect(shift.at(0)).toBeCloseTo(0)
      for (const part of ['low','service','under']) {
        const profile = segments.get(part+'_'+side)!.profile
        expect(profile.lanes.filter(l=>l.direction==='FORWARD')).toHaveLength(3)
        expect(profile.lanes.filter(l=>l.direction==='BACKWARD')).toHaveLength(part==='under'?5:3)
      }
    }
    const ramps = [...segments.values()].filter(s=>s.id.startsWith('ramp_'))
    expect(ramps).toHaveLength(4)
    for (const ramp of ramps) {
      const rows = clippedSections(ramp,cuts)!
      expect(rows[0].z).toBe(8)
      expect(rows.at(-1)!.z).toBe(0)
      for (let arc=0;arc<rows.at(-1)!.arc;arc+=.5) {
        const p = cutAt(rows,arc)
        const edge = Math.abs(p.y)-ramp.profile.totalWidth/2
        expect(edge).toBeGreaterThan(half+.48)
        if (edge<street+.24) expect(p.z-.55).toBeGreaterThan(4.5)
      }
    }
  })

  it('U20 仅允许沿平行宽绿化带落墩，避开窄分隔带和横穿路段',()=>{
    const deck = sample()
    deck.elevation.startZ = 8
    const lower = {...sample(),id:'street',elevation:{mode:'GROUND' as const,startZ:0,endZ:0},
      profile:{...DEFAULT_PROFILE,totalWidth:18,median:{type:'GRASS' as const,width:8}}}
    const piers = ()=>pierStations(deck,roadSections(deck.centerLine,deck.elevation),new Map([[lower.id,lower]]),30)
    expect(piers()).toHaveLength(3)
    lower.profile.median.width = 3
    expect(piers()).toHaveLength(0)
    lower.profile.median.width = 8
    lower.centerLine = [{x:45,y:-50},{x:45,y:50}]
    expect(piers().map(s=>s.x)).toEqual([15,75])
  })

  it('不等宽人行道与路缘共享边界，隔离带位于换向点', () => {
    const road = sample()
    road.profile.lanes.shift()
    road.profile.sidewalk.rightWidth = 1
    road.profile.totalWidth = 15
    const bands = sectionBands(road)
    const edges = bands.slice(0,5).map(({lo,hi})=>[lo,hi])
    expect(edges).toEqual([[-5.68,-5.5],[-7.5,-5.68],[6.5,6.68],[6.68,7.5],[1.5,3]])
    const markings = buildMarkingGeometries(road.centerLine,road.profile)
    for (const {geometry} of markings) {
      const p = geometry.getAttribute('position')
      for (let i=0; i<p.count; i++) {
        const d = p.getZ(i)
        expect(d >= -5.5 && d <= 6.5 && (d <= 1.5 || d >= 3)).toBe(true)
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

  it('U17 双车道匝道按两端手动标线分别绘制，隐藏的一半不补默认虚线', () => {
    const a = sample(), b = sample()
    a.profile = b.profile = BUILT_IN_PROFILES.find(p=>p.id==='ramp-2lane')!
    b.id = 'next'
    b.startNodeId = 'b'
    b.endNodeId = 'c'
    b.centerLine = [{x:90,y:0},{x:180,y:0}]
    b.elevation = {startZ:8,endZ:14,mode:'BRIDGE'}
    const roads = new Map([[a.id,a],[b.id,b]])
    const n: RoadNode = {id:'b',position:{x:90,y:0},elevation:8,controlMode:'NONE',
      connectedSegmentIds:[a.id,b.id],polygonVertices:[]}
    const layout = junctionLayout(n,roads)!
    n.polygonVertices = layout.vertices
    const surface = new THREE.BufferGeometry()
    surface.setAttribute('position',new THREE.BufferAttribute(junctionSurface(n,layout)!.positions,3))
    const {white,yellow} = junctionDividers(layout,surface,roads,
      id=>new Map([[0,{markingType:id===a.id ? 'SOLID_YELLOW' : 'NONE'}]]))
    expect(white).toBeUndefined()
    const points = yellow!.getAttribute('position')
    const xs = Array.from({length:points.count},(_,i)=>points.getX(i))
    expect(Math.min(...xs)).toBeLessThan(90)
    expect(Math.max(...xs)).toBeCloseTo(90)
    for (let i=0;i<points.count;i++) {
      expect(Math.abs(points.getZ(i))).toBeCloseTo(.075)
      expect(points.getY(i)).toBeCloseTo(8+(points.getX(i)-90)/15+.035,4)
    }
    yellow!.dispose()
    surface.dispose()
  })

  it('U09 两段桥相接时，护栏沿两侧连接两道切口，路面中心保持畅通', () => {
    const a = sample(), b = sample()
    a.elevation.startZ = a.elevation.endZ = b.elevation.startZ = b.elevation.endZ = 6
    b.id = 'next'
    b.startNodeId = 'b'
    b.endNodeId = 'c'
    b.centerLine = [{x:90,y:0},{x:180,y:0}]
    const roads = new Map([[a.id,a],[b.id,b]])
    const n: RoadNode = {id:'b',position:{x:90,y:0},elevation:6,controlMode:'NONE',
      connectedSegmentIds:[a.id,b.id],polygonVertices:[]}
    const layout = junctionLayout(n,roads)!
    n.polygonVertices = layout.vertices
    const mesh = junctionSurface(n,layout)!
    const surface = new THREE.Mesh(new THREE.BufferGeometry())
    surface.geometry.setAttribute('position',new THREE.BufferAttribute(mesh.positions,3))
    surface.geometry.setIndex(new THREE.BufferAttribute(mesh.indices,1))
    const furniture = useRoadFurniture()
    furniture.addCorners(surface,layout,roads)
    const rails = surface.children.filter(o=>o.name==='parapet') as THREE.Mesh[]
    expect(rails).toHaveLength(2)
    for (const rail of rails) {
      const pos = rail.geometry.getAttribute('position')
      const side = Math.sign(pos.getZ(0))
      for (let i=0;i<pos.count;i++) expect(pos.getZ(i)*side).toBeGreaterThanOrEqual(a.profile.totalWidth/2-.001)
      expect(Math.min(pos.getX(0),pos.getX(6))).toBeLessThan(90)
      expect(Math.max(pos.getX(0),pos.getX(6))).toBeGreaterThan(90)
    }
    furniture.dispose()
  })

  it('U10 例外模式的悬空匝道也有梁、两侧护栏和离地桥墩', () => {
    const ramp = sample()
    ramp.elevation = {startZ:0,endZ:6,mode:'ANARCHY'}
    const bands = () => sectionBands(ramp).map(b=>b.name)
    expect(bands()).toContain('deck')
    expect(bands().filter(b=>b==='parapet')).toHaveLength(2)
    const piers = () => pierStations(ramp,roadSections(ramp.centerLine,ramp.elevation),new Map(),30)
    expect(piers().map(p=>p.x)).toEqual([45,75])
    ramp.elevation.endZ = 0
    expect(bands()).not.toContain('parapet')
    expect(piers()).toEqual([])
    ramp.elevation = {startZ:-4,endZ:0,mode:'TUNNEL'}
    expect(bands()).not.toContain('deck')
    expect(bands()).toContain('lining')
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
        expect(p.getZ(i)*(start ? -1 : 1)).toBeGreaterThan(.75)
        expect(p.getY(i)).toBeCloseTo(2+p.getX(i)/15+.034,5)
      }
      geometry.dispose()
    }
    for (const lane of road.profile.lanes) lane.direction = 'FORWARD'
    expect(stopLine(road,sections,true)).toBeUndefined()
  })
})

describe('G04 桥墩资产生命周期', () => {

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
