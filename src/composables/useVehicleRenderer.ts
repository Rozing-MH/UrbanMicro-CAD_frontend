import { sectionInterval, type RoadSection } from '@/services/roadElevation'
import { vehicleGeometry } from '@/utils/vehicleGeometry'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { Ref } from 'vue'
import type { SimVehicle } from '@/types/simulation'
import { MAX_VEHICLES, VEHICLE_BUFFER_OFFSETS, VEHICLE_BUFFER_STRIDE, VEHICLE_SPECS } from '@/types/simulation'

const VEHICLE_TYPES = ['CAR', 'BUS', 'TRUCK', 'BIKE', 'TRAM'] as const

export const VEHICLE_COLORS: Record<string, number> = {
  CAR: 0x4fc3f7,
  BUS: 0xffd54f,
  TRUCK: 0xa5d6a7,
  BIKE: 0xff8a65,
  TRAM: 0xce93d8,
}

export interface VehicleLane {
  sections: RoadSection[]
  offset: number
  reverse: boolean
}

export function useVehicleRenderer(scene: Ref<THREE.Scene | null>) {
  const meshes: Map<string, THREE.InstancedMesh> = new Map()
  const wheels = new Map<string, THREE.InstancedMesh>()
  const wheelMaterial = new THREE.MeshStandardMaterial({ color: 0x252a30, roughness: 0.95 })
  const dummy = new THREE.Object3D()

  // 每种车型仅生成一套轮组，与车身共用实例变换，轮底在局部 y = -0.7 m。
  function createWheels(type: typeof VEHICLE_TYPES[number], body: THREE.InstancedMesh): THREE.InstancedMesh {
    const { width, length } = VEHICLE_SPECS[type]
    const tire = type === 'BIKE' ? new THREE.TorusGeometry(.271,.029,6,16).rotateY(Math.PI/2)
      : new THREE.CylinderGeometry(0.3, 0.3, 0.2, 12).rotateZ(Math.PI / 2)
    const parts = []
    for (const x of type === 'BIKE' ? [0] : [0.1 - width / 2, width / 2 - 0.1]) {
      for (const z of [-length * 0.34, length * 0.34]) parts.push(tire.clone().translate(x, -0.4, z))
    }
    const geometry = mergeGeometries(parts)
    tire.dispose()
    parts.forEach(part => part.dispose())
    const mesh = new THREE.InstancedMesh(geometry, wheelMaterial, MAX_VEHICLES)
    mesh.name = 'wheels-' + type
    mesh.instanceMatrix = body.instanceMatrix
    mesh.count = 0
    mesh.frustumCulled = false
    return mesh
  }

  function createVehicleMesh(type: typeof VEHICLE_TYPES[number], maxCount: number): THREE.InstancedMesh {
    const geo = vehicleGeometry(type,VEHICLE_COLORS[type])
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.4,
      metalness: 0.2,
    })
    const mesh = new THREE.InstancedMesh(geo, mat, maxCount)
    mesh.name = 'body-' + type
    mesh.userData.vehicleBody = true
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    mesh.count = 0
    mesh.frustumCulled = false
    return mesh
  }

  function init(): void {
    if (!scene.value) return
    for (const type of VEHICLE_TYPES) {
      const mesh = createVehicleMesh(type, MAX_VEHICLES)
      const tires = createWheels(type, mesh)
      mesh.userData.simVehicle = tires.userData.simVehicle = true
      scene.value.add(mesh, tires)
      wheels.set(type, tires)
      meshes.set(type, mesh)
    }
  }

  const target = new THREE.Vector3()

  function positionVehicle(lane: VehicleLane, progress: number, lateralOffset: number, length: number, reverse = lane.reverse): void {
    const { sections, offset } = lane
    const travel = reverse ? -1 : 1
    const arc = THREE.MathUtils.clamp(reverse ? 1 - progress : progress, 0, 1) * sections[sections.length - 1].arc
    const i = sectionInterval(sections, arc)
    const a = sections[i], b = sections[i + 1]
    const t = (arc - a.arc) / (b.arc - a.arc || 1)
    const d = offset + travel * lateralOffset
    const dx = b.x - a.x + d * (b.nx - a.nx)
    const dy = b.y - a.y + d * (b.ny - a.ny)
    const dz = b.z - a.z
    dummy.position.set(a.x + d * a.nx + dx * t, a.z + dz * t, a.y + d * a.ny + dy * t)
    target.set(dx, dz, dy).multiplyScalar(travel).add(dummy.position)
    alignVehicle(length)
  }

  function alignVehicle(length: number) {
    dummy.lookAt(target)
    // Worker 以车头为里程基准，模型原点在车身中心。
    dummy.translateZ(-length / 2)
    // 沿局部上轴抬升，前后轮随坡度同步俯仰。
    dummy.translateY(0.7)
    dummy.updateMatrix()
  }

  function update(vehicles: Map<string, SimVehicle>, lanePositions: Map<string, VehicleLane>): void {
    const counts: Map<string, number> = new Map()
    for (const type of meshes.keys()) counts.set(type, 0)

    for (const veh of vehicles.values()) {
      const positions = lanePositions.get(veh.currentLaneId)
      if (!positions || positions.sections.length < 2) continue

      const mesh = meshes.get(veh.type)
      if (!mesh) continue

      const idx = counts.get(veh.type) ?? 0
      if (idx >= MAX_VEHICLES) continue

      positionVehicle(positions, veh.progress, veh.lateralOffset, VEHICLE_SPECS[veh.type].length)
      mesh.setMatrixAt(idx, dummy.matrix)
      counts.set(veh.type, idx + 1)
    }

    for (const [type, mesh] of meshes) {
      mesh.count = counts.get(type) ?? 0
      wheels.get(type)!.count = mesh.count
      mesh.instanceMatrix.needsUpdate = true
    }
  }

  function updateFromBuffer(
    vehicleBuffer: Float32Array | null,
    count: number,
    lanePositions: Map<string, VehicleLane>,
    laneIds: string[],
  ): void {
    if (!vehicleBuffer) return
    const renderedCounts = new Map<string, number>()
    for (const type of VEHICLE_TYPES) renderedCounts.set(type, 0)

    for (let i = 0; i < Math.min(count, MAX_VEHICLES); i++) {
      const base = i * VEHICLE_BUFFER_STRIDE
      const progress = vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.progress]
      const lateralOffset = vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.lateralOffset]
      const laneIndex = Math.trunc(vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.laneIndex])
      const typeIndex = Math.trunc(vehicleBuffer[base + VEHICLE_BUFFER_OFFSETS.typeIndex])

      const vehicleType = VEHICLE_TYPES[typeIndex] ?? 'CAR'
      const mesh = meshes.get(vehicleType)
      const laneId = laneIds[laneIndex]
      if (!mesh || !laneId) continue

      const positions = lanePositions.get(laneId)
      if (!positions || positions.sections.length < 2) continue

      const length = VEHICLE_SPECS[vehicleType].length
      const slot = VEHICLE_BUFFER_OFFSETS
      if (vehicleBuffer[base + slot.guided]) {
        const angle = vehicleBuffer[base + slot.heading], pitch = vehicleBuffer[base + slot.pitch]
        dummy.position.set(vehicleBuffer[base+slot.headX],vehicleBuffer[base+slot.headZ],vehicleBuffer[base+slot.headY])
        target.set(Math.cos(angle)*Math.cos(pitch),Math.sin(pitch),Math.sin(angle)*Math.cos(pitch)).add(dummy.position)
        alignVehicle(length)
      } else {
        positionVehicle(positions, progress, lateralOffset, length, positions.reverse || !!vehicleBuffer[base + slot.reverse])
      }

      const rendered = renderedCounts.get(vehicleType) ?? 0
      mesh.setMatrixAt(rendered, dummy.matrix)
      renderedCounts.set(vehicleType, rendered + 1)
    }

    for (const [type, mesh] of meshes) {
      mesh.count = renderedCounts.get(type) ?? 0
      wheels.get(type)!.count = mesh.count
      mesh.instanceMatrix.needsUpdate = true
    }
  }

  function dispose(): void {
    for (const mesh of wheels.values()) {
      scene.value?.remove(mesh)
      mesh.geometry.dispose()
      mesh.dispose()
    }
    wheels.clear()
    wheelMaterial.dispose()
    for (const mesh of meshes.values()) {
      scene.value?.remove(mesh)
      mesh.dispose()
      mesh.geometry.dispose()
      ;(mesh.material as THREE.Material).dispose()
    }
    meshes.clear()
  }

  function clear(): void {
    for (const mesh of meshes.values()) mesh.count = 0
    for (const mesh of wheels.values()) mesh.count = 0
  }

  return { init, update, updateFromBuffer, clear, dispose }
}
