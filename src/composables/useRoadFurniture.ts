import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { RoadSegment } from '@/types/road-network'
import type { RoadSection } from '@/services/roadElevation'
import { DECK_DEPTH, pierStations, sectionBands, sweepBand } from '@/utils/roadFurniture'
import { transitionWalks } from '@/utils/transitionWalks'
import { junctionWalks } from '@/utils/junctionWalks'
import type { JunctionLayout } from '@/services/junctionGeometry'
import { pier } from '@/utils/roadAssets.json'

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
      if (child instanceof THREE.Mesh) child.geometry.dispose()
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
    if (fork) {
      const main = roads.get(fork.through.id)!
      const a = fork.entry.section, b = fork.through.section
      const arc = Math.hypot(b.x-a.x,b.y-a.y)
      const axis = {nx:(a.y-b.y)/arc,ny:(b.x-a.x)/arc}
      for (const band of sectionBands(main)) {
        if (!band.name.startsWith('median:') && band.name !== 'deck') continue
        const geo = sweepBand([{...a,...axis,arc:0},{...b,...axis,arc}],band)
        const mesh = new THREE.Mesh(geo,material(band.color))
        mesh.name = band.name
        surface.add(mesh)
      }
    }
    const taper = fork && transitionWalks(fork,roads.get(fork.through.id)!.profile.median.width)
    const {walks,curbs,edges} = taper ?? junctionWalks(layout,surface.geometry,roads)
    function add(name: string, points: number[], color: number) {
      if (!points.length) return
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position',new THREE.Float32BufferAttribute(points,3))
      geo.computeVertexNormals()
      const mesh = new THREE.Mesh(geo,material(color))
      mesh.name = name
      surface.add(mesh)
    }
    if (taper) add('median-lines',taper.yellow,0xe0bb3a)
    add('corner-sidewalk',walks,0xb2b4b4)
    add('corner-curb',curbs,0xe3ded1)
    if (edges.length) return new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(edges,3))
  }

  function rebuild(scene: THREE.Scene, seg: RoadSegment, sections: RoadSection[], roads: Map<string,RoadSegment>) {
    remove(seg.id)
    if (sections.length < 2 || disposed) return
    const group = new THREE.Group()
    group.name = 'section:' + seg.id
    for (const band of sectionBands(seg)) {
      const mesh = new THREE.Mesh(sweepBand(sections,band),material(band.color))
      mesh.name = band.name
      group.add(mesh)
    }
    for (const s of pierStations(seg,sections,roads,pier.spacing)) {
      const support = new THREE.Group()
      support.name = 'pier'
      support.position.set(s.x,0,s.y)
      support.scale.set(pier.diameter,s.z-DECK_DEPTH,pier.diameter)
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
    if (model) releaseModel(model)
    model = undefined
  }

  return {rebuild,addCorners,remove,dispose}
}
