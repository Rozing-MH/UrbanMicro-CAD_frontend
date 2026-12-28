import * as THREE from 'three'
import type { RoadSection } from '@/services/roadElevation'

// 盖梁横向宽度随断面缩放，顶部与梁底齐平。
export function capGeometry() {
  const outline = new THREE.Shape()
  outline.moveTo(-.5,0)
  outline.lineTo(.5,0)
  outline.lineTo(.5,-.38)
  outline.lineTo(.12,-1.15)
  outline.lineTo(-.12,-1.15)
  outline.lineTo(-.5,-.38)
  outline.closePath()
  return new THREE.ExtrudeGeometry(outline,{depth:1.9,bevelEnabled:false}).translate(0,0,-.95)
}

export function exitSignMaterial() {
  const canvas = document.createElement('canvas')
  canvas.width = 768
  canvas.height = 256
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#075698'
  ctx.fillRect(0,0,768,256)
  ctx.strokeStyle = ctx.fillStyle = '#ffffff'
  ctx.lineWidth = 7
  ctx.strokeRect(10,10,748,236)
  ctx.textAlign = 'center'
  ctx.font = 'bold 106px "Microsoft YaHei",sans-serif'
  ctx.fillText('地面道路',296,141)
  ctx.font = 'bold 44px sans-serif'
  ctx.fillText('出 口   EXIT',296,208)
  ctx.lineWidth = 22
  ctx.beginPath()
  ctx.moveTo(556,193)
  ctx.lineTo(685,64)
  ctx.moveTo(585,64)
  ctx.lineTo(685,64)
  ctx.lineTo(685,164)
  ctx.stroke()
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  return new THREE.MeshBasicMaterial({map})
}

// 本地 +X 指向行车右侧，+Z 面向来车。立杆放在外侧路肩内。
export function addExitSign(group: THREE.Group, section: RoadSection, start: boolean, half: number,
  steel: THREE.Material, sign: THREE.Material) {
  const side = start ? -1 : 1
  const yaw = Math.atan2(-side*section.ny,side*section.nx)
  const post = half-.45, center = post-2.7
  function add(geometry: THREE.BufferGeometry, mat: THREE.Material, x: number,y: number,z: number) {
    const mesh = new THREE.Mesh(geometry,mat)
    mesh.rotation.y = yaw
    mesh.position.set(x,y,z).applyQuaternion(mesh.quaternion)
    mesh.position.add(new THREE.Vector3(section.x,section.z,section.y))
    group.add(mesh)
    return mesh
  }
  add(new THREE.CylinderGeometry(.12,.16,7.4,12),steel,post,3.7,0)
  add(new THREE.BoxGeometry(5.6,2,.15),steel,center,6.45,0)
  add(new THREE.PlaneGeometry(5.6,2),sign,center,6.45,.08).name = 'viaduct-exit'
}
