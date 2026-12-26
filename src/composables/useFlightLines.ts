import * as THREE from 'three'
import type { Ref } from 'vue'
import type { FlightTrack } from '@/services/flightLineService'
import { VEHICLE_COLORS } from './useVehicleRenderer'

const vertexShader = `
attribute float distanceAlong;
varying float arc;
void main() {
  arc = distanceAlong;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`
const fragmentShader = `
uniform vec3 tint;
uniform float head;
uniform float time;
varying float arc;
void main() {
  // 历史实线，计划虚线。亮点沿行驶方向推进，暂停时随仿真时钟冻结。
  float phase = mod(arc - time * 6.0, 5.0);
  if (arc > head && phase > 3.0) discard;
  float pulse = 1.0 - smoothstep(0.0, 0.9, phase);
  gl_FragColor = vec4(mix(tint, vec3(1.0), 0.7 * pulse), 1.0);
  #include <colorspace_fragment>
}
`

export function useFlightLines(scene: Ref<THREE.Scene | null>) {
  const group = new THREE.Group()
  group.name = 'flightLines'
  const lines = new Map<string, THREE.Line<THREE.BufferGeometry, THREE.ShaderMaterial>>()
  const time = { value: 0 }

  function draw(track: FlightTrack) {
    const { id, type, history, plan, progress } = track
    const start = plan.points.findIndex(p => p.progress > progress)
    const count = history.length + (start < 0 ? 0 : plan.points.length-start)
    let line = lines.get(id)
    if (!line) {
      const material = new THREE.ShaderMaterial({
        vertexShader, fragmentShader,
        uniforms: { time, head: { value: 0 }, tint: { value: new THREE.Color(VEHICLE_COLORS[type]) } },
      })
      line = new THREE.Line(new THREE.BufferGeometry(), material)
      line.frustumCulled = false
      line.userData = { vehicleId: id, vehicleType: type }
      lines.set(id, line)
      group.add(line)
    }
    if ((line.geometry.getAttribute('position')?.count ?? 0) < count) {
      const capacity = THREE.MathUtils.ceilPowerOfTwo(count)
      line.userData.headIndex = -1
      line.geometry.dispose()
      line.geometry = new THREE.BufferGeometry()
      line.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity*3),3).setUsage(THREE.DynamicDrawUsage))
      line.geometry.setAttribute('distanceAlong', new THREE.BufferAttribute(new Float32Array(capacity),1).setUsage(THREE.DynamicDrawUsage))
    }
    const positions = line.geometry.getAttribute('position')
    const distances = line.geometry.getAttribute('distanceAlong')
    // 已上传的历史点不再变化。追加本批样本，覆盖上帧的计划段。
    const from = line.userData.headIndex + 1
    let arc = from ? line.material.uniforms.head.value : 0
    let last = history[Math.max(0,from-1)]
    for (let i = from; i < count; i++) {
      const point = i < history.length ? history[i] : plan.points[start+i-history.length]
      arc += Math.hypot(point.x-last.x, point.y-last.y, point.z-last.z)
      positions.setXYZ(i, point.x, point.z+1.8, point.y)
      distances.setX(i, arc)
      if (i === history.length-1) line.material.uniforms.head.value = arc
      last = point
    }
    line.userData.headIndex = history.length-1
    if (count > from) {
      for (const attr of [positions, distances]) {
        if (attr instanceof THREE.BufferAttribute) {
          attr.addUpdateRange(from*attr.itemSize, (count-from)*attr.itemSize)
          attr.needsUpdate = true
        }
      }
    }
    line.geometry.setDrawRange(0,count)
  }

  function sync(tracks: FlightTrack[], seconds: number) {
    time.value = seconds
    const stale = new Set(lines.keys())
    if (tracks.length && !group.parent) scene.value?.add(group)
    for (const track of tracks) {
      stale.delete(track.id)
      draw(track)
    }
    for (const id of stale) {
      const line = lines.get(id)!
      line.removeFromParent()
      line.geometry.dispose()
      line.material.dispose()
      lines.delete(id)
    }
    if (!lines.size) group.removeFromParent()
  }

  return { sync, dispose: () => sync([],0) }
}
