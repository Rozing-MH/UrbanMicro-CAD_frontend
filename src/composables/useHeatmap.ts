import * as THREE from 'three'
import type { Ref } from 'vue'
import { LOS_COLORS, type HeatmapMode } from '@/types/evaluation'
import type { MapMetric } from '@/services/segmentDelay'

const { A: green, C: yellow, E: red } = LOS_COLORS
const ratio = { max: 1, colors: [green, yellow, red] }
export const heatScales = {
  LIVE: { title: '实时车数 · 每段双向合计（辆）', min: 1, max: 9, colors: [green, yellow, red] },
  VOLUME: { ...ratio, title: '流量 / 容量 · 路段', field: 'volumeCapacity' },
  CONGESTION: { ...ratio, title: '拥堵 · 单道最高流容比', field: 'peakLaneRatio' },
  SPEED: { title: '平均速度 (m/s)', field: 'avgSpeed', max: 20, colors: [red, yellow, green] },
  DELAY: { title: '信控延误 (秒/车)', field: 'delay', max: 80, colors: [green, yellow, red] },
} as const

export function heatColor(metric: MapMetric, mode: Exclude<HeatmapMode,'LIVE'>): THREE.Color | null {
  if (mode === 'NONE') return null
  if (mode === 'LOS') return metric.los ? new THREE.Color(LOS_COLORS[metric.los]) : null
  if (mode === 'DELAY' && metric.estimate) return gradient(1 - metric.estimate.speedRatio, heatScales.DELAY.colors)
  const { field, max, colors } = heatScales[mode]
  const value = metric[field]
  if (value === null) return null
  return gradient(value / max, colors)
}

export function liveColor(count: number) {
  const {min, max, colors} = heatScales.LIVE
  return count > 0 ? gradient((count - min) / (max - min), colors) : null
}

function gradient(fraction: number, colors: readonly string[]) {
  // 与 CSS 图例同在 sRGB 插值，材质按 Three 的线性工作空间接收颜色。
  const t = THREE.MathUtils.clamp(fraction, 0, 1) * 2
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

  function sync(mode: HeatmapMode, metrics: Map<string, MapMetric>, roads: Map<string, THREE.Mesh>,
    counts?: Map<string,number>) {
    const parent = scene.value
    if (!parent) return
    const stale = new Set(overlays.keys())
    const paint = (id: string, color: THREE.Color | null) => {
      const road = roads.get(id)
      if (!road || !color) return
      stale.delete(id)
      let mesh = overlays.get(id)
      if (!mesh) {
        mesh = new THREE.Mesh(road.geometry, new THREE.MeshBasicMaterial({
          polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, toneMapped: false,
        }))
        mesh.name = 'heatmap'
        mesh.userData.segmentId = id
        overlays.set(id, mesh)
        parent.add(mesh)
      }
      mesh.geometry = road.geometry
      mesh.material.color.copy(color)
    }
    if (mode === 'LIVE') {
      counts?.forEach((count,id)=>paint(id,liveColor(count)))
    } else if (mode !== 'NONE') {
      for (const [id, metric] of metrics) paint(id,heatColor(metric,mode))
    }
    for (const id of stale) remove(id)
  }

  function dispose() {
    for (const id of overlays.keys()) remove(id)
  }

  return { sync, dispose }
}
