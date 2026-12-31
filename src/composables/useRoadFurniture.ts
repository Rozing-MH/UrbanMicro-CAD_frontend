import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { RoadSegment } from '@/types/road-network'
import type { RoadSection } from '@/services/roadElevation'
import { DECK_DEPTH, hasDeck, pierStations, sectionBands, sweepBand } from '@/utils/roadFurniture'
import { transitionWalks } from '@/utils/transitionWalks'
import { junctionWalks } from '@/utils/junctionWalks'
import { junctionHeight, medianShift } from '@/utils/junctionMarkings'
import type { JunctionLayout } from '@/services/junctionGeometry'
import { pier } from '@/utils/roadAssets.json'
import { cutAt } from '@/services/roadElevation'
import { addExitSign, capGeometry, exitSignMaterial } from '@/utils/viaductFurniture'

// 静态资产的副本共享 GPU 资源，最后一个视口所有者退出时只释放一次。
function releaseModel(model: THREE.Group) {
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>()
  model.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return
    resources.add(object.geometry)
    for (const material of [object.material].flat()) {
      resources.add(material)
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) resources.add(value)
      }
    }
  })
  for (const resource of resources) {
    resource.dispose()
    if (resource instanceof THREE.Texture && typeof ImageBitmap !== 'undefined' && resource.image instanceof ImageBitmap) resource.image.close()
  }
}

export function useRoadFurniture() {
  const groups = new Map<string, THREE.Group>()
  const materials = new Map<number, THREE.MeshStandardMaterial>()
  let model: THREE.Group | undefined
  let cap: THREE.BufferGeometry | undefined
  let exitSign: THREE.MeshBasicMaterial | undefined
  let loading = false
  let disposed = false

  function loadPier() {
    if (loading || model || disposed) return
    loading = true
    new GLTFLoader().loadAsync(import.meta.env.BASE_URL + pier.model)
      .then(result => result.scene)
      .catch(() => {
        console.warn('桥墩模型加载失败，使用圆柱替代')
        const fallback = new THREE.Group()
        fallback.add(new THREE.Mesh(
          new THREE.CylinderGeometry(.5,.5,1,12).translate(0,.5,0),
          new THREE.MeshStandardMaterial({color:0xb1b6ba}),
        ))
        return fallback
      }).then(asset => {
        if (disposed) return releaseModel(asset)
        model = asset
        // 只填充当前仍挂载的占位组，异步加载期间可能已经撤销、换工程或卸载。
        for (const group of groups.values()) {
          for (const child of group.children) if (child.name === 'pier') child.add(asset.clone())
        }
      })
  }

  function remove(id: string) {
    const group = groups.get(id)
    if (!group) return
    group.removeFromParent()
    for (const child of group.children) {
      if (child instanceof THREE.Mesh && child.geometry!==cap) child.geometry.dispose()
    }
    groups.delete(id)
  }

  function material(color: number) {
    let mat = materials.get(color)
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({color, roughness:.9})
      materials.set(color,mat)
    }
    return mat
  }

  function addCorners(surface: THREE.Mesh, layout: JunctionLayout, roads: Map<string,RoadSegment>) {
    const fork = layout.transition
    const shift = medianShift(layout,roads)
    if (shift) {
      const [a,b] = layout.arms
      const band = sectionBands(roads.get(a.id)!).find(s=>s.name.startsWith('median:'))!
      const {nx,ny,length} = shift
      const height = junctionHeight(surface.geometry)
      const rows = Array.from({length:33},(_,i)=>{
        const t = i/32, offset = shift.start+shift.at(t)
        const x=a.section.x*(1-t)+b.section.x*t+nx*offset
        const y=a.section.y*(1-t)+b.section.y*t+ny*offset
        return {x,y,z:height(x,y) ?? a.section.z*(1-t)+b.section.z*t,arc:t*length,nx,ny}
      })
      const half = (band.hi-band.lo)/2
      const mesh = new THREE.Mesh(sweepBand(rows,{...band,lo:-half,hi:half}),material(band.color))
      mesh.name = band.name
      surface.add(mesh)
    }
    const through = fork?.through ?? layout.drawnRamp?.trunk
    const entry = fork?.entry ?? layout.drawnRamp?.opposite
    if (through && entry) {
      const main = roads.get(through.id)!
      const a = entry.section, b = through.section
      const arc = Math.hypot(b.x-a.x,b.y-a.y)
      const axis = {nx:(a.y-b.y)/arc,ny:(b.x-a.x)/arc}
      const spine=layout.drawnRamp?.spine
      const median=(road:RoadSegment,reverse:boolean)=>{
        const band=sectionBands(road).find(s=>s.name.startsWith('median:'))
        return band && reverse ? {...band,lo:-band.hi,hi:-band.lo} : band
      }
      const endBand=median(main,!!spine && !through.start)
      const startBand=spine && median(roads.get(entry.id)!,entry.start)
      const template=endBand ?? startBand
      if (template) {
        // 无中分带的一端收尖到路面，偏心断面按行进方向镜像。
        const tip={...template,lo:0,hi:0,top:0}
        const band=endBand ?? tip
        const height=junctionHeight(surface.geometry)
        const rows=spine?.map(s=>({...s,z:height(s.x,s.y) ?? s.z}))
        const geo = sweepBand(rows ?? [{...a,...axis,arc:0},{...b,...axis,arc}],band,
          spine ? startBand ?? tip : undefined)
        const mesh = new THREE.Mesh(geo,material(band.color))
        mesh.name = band.name
        surface.add(mesh)
      }
    }
    const taper = fork && transitionWalks(fork,roads.get(fork.through.id)!.profile.median.width)
    const {walks,curbs,edges,corners} = taper ?? junctionWalks(layout,surface.geometry,roads)
    function add(name: string, points: number[], color: number) {
      if (!points.length) return
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position',new THREE.Float32BufferAttribute(points,3))
      geo.computeVertexNormals()
      const mesh = new THREE.Mesh(geo,material(color))
      mesh.name = name
      surface.add(mesh)
    }
    // 路口底面复用路面三角形，侧梁与护栏只跟随相邻道路之间的外轮廓。
    const elevated = layout.arms.map(arm => hasDeck(roads.get(arm.id)!.elevation))
    if (elevated.some(Boolean)) {
      const underside: number[] = [], fascia: number[] = []
      const position = surface.geometry.getAttribute('position')
      const index = surface.geometry.index
      if (index) for (let i=index.count-1; i>=0; i--) {
        const k = index.getX(i)
        underside.push(position.getX(k),position.getY(k)-DECK_DEPTH,position.getZ(k))
      }
      for (const [i,edge] of corners.entries()) {
        const next = (i+1)%corners.length
        if (!elevated[i] && !elevated[next]) continue
        const sections = edge.map((p,k) => {
          const a = edge[Math.max(0,k-1)], b = edge[Math.min(edge.length-1,k+1)]
          const span = Math.hypot(b.x-a.x,b.z-a.z) || 1
          let nx = (a.z-b.z)/span, ny = (b.x-a.x)/span
          // 端点直接复用道路法向，避免弯道、斜切口处留下半个护栏宽的缝。
          if (k === 0 || k === edge.length-1) {
            const arm = layout.arms[k === 0 ? i : next]
            const sign = arm.start === (k === 0) ? -1 : 1
            nx = arm.section.nx*sign
            ny = arm.section.ny*sign
          }
          if (k) {
            const u = [a.x,a.y,a.z], v = [p.x,p.y,p.z]
            const low = [a.x,a.y-DECK_DEPTH,a.z], end = [p.x,p.y-DECK_DEPTH,p.z]
            fascia.push(...u,...v,...low,...low,...v,...end)
          }
          return {x:p.x,y:p.z,z:p.y,nx,ny,arc:k}
        })
        const rail = new THREE.Mesh(sweepBand(sections,{
          name:'parapet', color:0xd5d8dc, lo:-.24, hi:0, base:0, top:.85,
        }),material(0xd5d8dc))
        rail.name = 'parapet'
        surface.add(rail)
      }
      add('deck',underside,0x8e939b)
      add('fascia',fascia,0x8e939b)
    }
    if (taper) add('median-lines',taper.yellow,0xe0bb3a)
    add('corner-sidewalk',walks,0xb2b4b4)
    add('corner-curb',curbs,0xe3ded1)
    if (edges.length) return new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(edges,3))
  }

  function rebuild(scene: THREE.Scene, seg: RoadSegment, sections: RoadSection[], roads: Map<string,RoadSegment>,
    layouts?: Map<string,JunctionLayout>) {
    remove(seg.id)
    if (sections.length < 2 || disposed) return
    const group = new THREE.Group()
    group.name = 'section:' + seg.id
    for (const band of sectionBands(seg)) {
      const mesh = new THREE.Mesh(sweepBand(sections,band),material(band.color))
      mesh.name = band.name
      group.add(mesh)
    }
    const viaduct = (seg.furniture==='VIADUCT' || seg.profile.id?.startsWith('viaduct-deck-')) && seg.elevation.mode==='BRIDGE'
    const length = sections.at(-1)!.arc
    if (viaduct && length>35) {
      for (const id of [seg.startNodeId,seg.endNodeId]) {
        const entry = layouts?.get(id)?.transition?.entry
        if (entry?.id!==seg.id) continue
        const s = cutAt(sections,entry.start?24:length-24)
        addExitSign(group,s,entry.start,entry.width,material(0x89949e),exitSign ??= exitSignMaterial())
      }
    }
    for (const s of pierStations(seg,sections,roads,pier.spacing)) {
      const support = new THREE.Group()
      support.name = 'pier'
      support.position.set(s.x,0,s.y)
      const height = s.z-DECK_DEPTH
      const withCap = viaduct && height>6
      support.scale.set(pier.diameter,height-(withCap?1.1:0),pier.diameter)
      if (withCap) {
        const beam = new THREE.Mesh(cap ??= capGeometry(),material(0xa7adb1))
        beam.name = 'pier-cap'
        beam.position.set(s.x,height,s.y)
        beam.rotation.y = Math.atan2(-s.ny,s.nx)
        beam.scale.x = seg.profile.totalWidth*.72
        group.add(beam)
      }
      if (model) support.add(model.clone())
      else loadPier()
      group.add(support)
    }
    groups.set(seg.id,group)
    scene.add(group)
  }

  function dispose() {
    disposed = true
    for (const id of groups.keys()) remove(id)
    materials.forEach(m => m.dispose())
    materials.clear()
    cap?.dispose()
    exitSign?.map?.dispose()
    exitSign?.dispose()
    if (model) releaseModel(model)
    model = undefined
  }

  return {rebuild,addCorners,remove,dispose}
}
