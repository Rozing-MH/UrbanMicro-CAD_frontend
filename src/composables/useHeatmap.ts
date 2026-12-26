import * as THREE from 'three'
import type { Ref } from 'vue'
import { LOS_COLORS, type HeatmapMode, type SegmentMetric } from '@/types/evaluation'

const { A: green, C: yellow, E: red } = LOS_COLORS
const ratio = { max: 1, colors: [green, yellow, red] }
export const heatScales = {
  VOLUME: { ...ratio, title: '流量 / 容量 · 路段', field: 'volumeCapacity' },
  CONGESTION: { ...ratio, title: '拥堵 · 单道最高流容比', field: 'peakLaneRatio' },
  SPEED: { title: '平均速度 (m/s)', field: 'avgSpeed', max: 20, colors: [red, yellow, green] },
  DELAY: { title: '信控延误 (秒/车)', field: 'delay', max: 80, colors: [green, yellow, red] },
} as const

export function heatColor(metric: SegmentMetric, mode: HeatmapMode): THREE.Color | null {
  if (mode === 'NONE') return null
  if (mode === 'LOS') return metric.los ? new THREE.Color(LOS_COLORS[metric.los]) : null
  const { field, max, colors } = heatScales[mode]
  const value = metric[field]
  if (value === null) return null
  // 与 CSS 图例同在 sRGB 插值，材质按 Three 的线性工作空间接收颜色。
  const t = THREE.MathUtils.clamp(value / max, 0, 1) * 2
  const i = t < 1 ? 0 : 1
  return new THREE.Color(colors[i]).convertLinearToSRGB()
    .lerp(new THREE.Color(colors[i+1]).convertLinearToSRGB(), t-i).convertSRGBToLinear()
}

export function useHeatmap(scene: Ref<THREE.Scene | null>) {
  const overlays = new Map<string, THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>>()

  function remove(id: string) {
    const mesh = overlays.get(id)!
    mesh.removeFromParent()
    mesh.material.dispose()
    // 几何体与路面共享，由 RoadRenderer 释放。
    overlays.delete(id)
  }

  function sync(mode: HeatmapMode, metrics: Map<string, SegmentMetric>, roads: Map<string, THREE.Mesh>) {
    if (!scene.value) return
    const stale = new Set(overlays.keys())
    if (mode !== 'NONE') for (const [id, metric] of metrics) {
      const road = roads.get(id)
      const color = heatColor(metric, mode)
      if (!road || !color) continue
      stale.delete(id)
      let mesh = overlays.get(id)
      if (!mesh) {
        mesh = new THREE.Mesh(road.geometry, new THREE.MeshBasicMaterial({
          polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, toneMapped: false,
        }))
        mesh.name = 'heatmap'
        mesh.userData.segmentId = id
        overlays.set(id, mesh)
        scene.value.add(mesh)
      }
      mesh.geometry = road.geometry
      mesh.material.color.copy(color)
    }
    for (const id of stale) remove(id)
  }

  function dispose() {
    for (const id of overlays.keys()) remove(id)
  }

  return { sync, dispose }
}
