import * as THREE from 'three'
import type { Ref } from 'vue'
import type { RoadNode, RoadSegment } from '@/types/road-network'
import { districtNames, neighborhood } from '@/services/neighborhood'

function facade() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#f3f1e9'
  ctx.fillRect(0,0,128,128)
  for(let row=0;row<4;row++) {
    ctx.fillStyle = '#c6ccce'
    ctx.fillRect(0,32*row,128,3)
    for(let col=0;col<5;col++) {
      const x = 6+col*25, y = row*32+8
      ctx.fillStyle = '#364659'
      ctx.fillRect(x,y,16,17)
      ctx.fillStyle = (col+row*3)%7===0 ? '#ffdea3' : '#7c98ad'
      ctx.fillRect(x+2,y+3,12,12)
      ctx.fillStyle = '#abbbbf'
      ctx.fillRect(x+7,y+3,2,12)
    }
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  return texture
}

function districtLabel(name:string) {
  const c = document.createElement('canvas')
  c.width = 320
  c.height = 96
  const ctx = c.getContext('2d')!
  ctx.fillStyle = 'rgba(19,34,49,.85)'
  ctx.beginPath()
  ctx.roundRect(6,6,308,84,22)
  ctx.fill()
  ctx.font = 'bold 50px "Microsoft YaHei",sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#deeff1'
  ctx.fillText(name,160,51)
  const map = new THREE.CanvasTexture(c)
  map.colorSpace = THREE.SRGBColorSpace
  const label = new THREE.Mesh(new THREE.PlaneGeometry(),new THREE.MeshBasicMaterial({map,transparent:true,depthWrite:false}))
  label.name = name
  label.userData.district = true
  return label
}

export function useNeighborhood(scene: Ref<THREE.Scene|null>) {
  const group = new THREE.Group()
  group.name = 'neighborhood'
  const labels: ReturnType<typeof districtLabel>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear() {
    clearTimeout(timer)
    group.removeFromParent()
    for(const obj of group.children) {
      if (obj instanceof THREE.Mesh) {
        if (obj instanceof THREE.InstancedMesh) obj.dispose()
        obj.geometry.dispose()
        obj.material.map?.dispose()
        obj.material.dispose()
      }
    }
    group.clear()
    labels.length = 0
  }

  function populate(nodes: Map<string,RoadNode>, segments: Map<string,RoadSegment>) {
    const lots = neighborhood(nodes.values(),segments.values())
    if (!scene.value || !lots.length) return
    const matrix = new THREE.Matrix4()
    function batch(name:string, geo:THREE.BufferGeometry, texture?: THREE.Texture) {
      const mesh = new THREE.InstancedMesh(geo,new THREE.MeshStandardMaterial({map:texture,roughness:.94}),lots.length)
      mesh.count = 0
      mesh.name = name
      group.add(mesh)
      return (x:number,z:number,y:number,w:number,h:number,d:number,color:number)=>{
        mesh.setMatrixAt(mesh.count,matrix.makeScale(w,h,d).setPosition(x,y,z))
        mesh.setColorAt(mesh.count++,new THREE.Color(color))
      }
    }
    const box = () => new THREE.BoxGeometry(1,1,1)
    const wall = batch('buildings',box(),facade())
    const plot = batch('gardens',box())
    const tree = batch('trees',new THREE.DodecahedronGeometry(.5))
    const flat = batch('terraces',box())
    const attic = batch('roofs',new THREE.CylinderGeometry(0,Math.SQRT1_2,1,4).rotateY(Math.PI/4))
    const service = batch('rooftop',box())
    const names = new Set<string>()
    for (const lot of lots) {
      const {x,y:z,width:w,depth:d,height:h,variant:i,district} = lot
      const tint = [0xc7cfd6,0xdfd4be,0xc4b4a4,0xa9b9bf][i]
      plot(x,z,.035,19,.07,18,0x536c5f)
      wall(x,z,h/2,w,h,d,tint)
      tree(x-7,z+7,2.3,4,5,4,[0x456e54,0x67895e,0x49755e,0x618063][i])
      if(lot.pitched) attic(x,z,h+1.25,w+.7,2.6,d+.7,[0xb47459,0x87544b,0x697b8b,0x976c55][i])
      else {
        flat(x,z,h+.17,w+.4,.36,d+.4,0x8899a7)
        service(x+1.5,z+1,h+.78,4,1.2,3,tint)
      }
      const name = districtNames[district]
      if (names.size>=6 || names.has(name) || labels.some(l=>Math.hypot(x-l.position.x,z-l.position.z)<132)) continue
      const label = districtLabel(name)
      label.position.set(x,h+6,z)
      labels.push(label)
      group.add(label)
      names.add(name)
    }
    scene.value.add(group)
  }

  function schedule(nodes:Map<string,RoadNode>,segments:Map<string,RoadSegment>,show:boolean) {
    clear()
    if (show && segments.size) timer = setTimeout(()=>populate(nodes,segments),180)
  }

  function update(camera:THREE.Camera|null) {
    if (!camera) return
    for (const label of labels) {
      const distance = label.position.distanceTo(camera.position)
      label.quaternion.copy(camera.quaternion)
      label.visible = distance>65 && distance<1400
      const width = Math.min(54,distance*.105)
      label.scale.set(width,width*.3,1)
    }
  }
  return {schedule,update,clear,group}
}
