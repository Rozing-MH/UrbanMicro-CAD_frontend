import * as THREE from 'three'
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js'

// 用顶点色合并固定部件，避免每个车窗、灯罩或车灯单独提交绘制。
export function coloredParts() {
  const parts: THREE.BufferGeometry[] = []
  let count = 0
  function add(geometry: THREE.BufferGeometry, color: number) {
    const tint = new THREE.Color(color)
    const vertices = geometry.attributes.position.count
    const rgb = new Float32Array(vertices*3)
    for (let i=0; i<vertices; i++) tint.toArray(rgb,3*i)
    geometry.setAttribute('color',new THREE.BufferAttribute(rgb,3))
    parts.push(geometry)
    const start = count
    count += vertices
    return {start,count:vertices}
  }
  function build() {
    const geometry = mergeGeometries(parts)
    parts.forEach(p => p.dispose())
    return geometry
  }
  return {add,build}
}
