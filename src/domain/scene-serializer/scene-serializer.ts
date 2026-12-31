import { checkOptions } from '@/types/simulation'
import { readSceneSettings } from '@/services/sceneSettings'
import { checkEnvironment } from '@/services/environment'
import type { RoadNetwork } from '@/types/road-network'
import type { TrafficRuleSetData } from '@/types/traffic-rule'
import type { ODMatrix, VehicleMixConfig } from '@/types/simulation'
import type { ProjectPayload, SceneRebuildResult } from './types'
import { serializeScene } from './serialize-scene'
import { migratePayload } from './migrate-payload'
import { rebuildTopology, rebuildRules } from './rebuild-topology'
import { laneArrowKey } from '@/utils/roadGeometry'

// ============================================================
// SceneSerializer 领域服务 — 对齐设计文档 §4.5.2
// Push-in/Pull-out 模式：零 Pinia/Vue 依赖
// ============================================================

export class SceneSerializer {
  /** 序列化：Store 域对象 → 持久化格式 */
  serialize(
    network: RoadNetwork,
    ruleSets: TrafficRuleSetData[],
    odMatrix: ODMatrix,
    vehicleMix: VehicleMixConfig,
  ): ProjectPayload {
    return serializeScene(network, ruleSets, odMatrix, vehicleMix)
  }

  /** 反序列化：持久化格式 → 重建结果（调用方按路由标签分发到各 Store） */
  deserialize(payload: ProjectPayload): SceneRebuildResult {
    const simulation = payload.ruleData?.simulation
    const environment = payload.topologyData?.environment
    if (environment !== undefined) checkEnvironment(environment)
    if (simulation !== undefined) checkOptions(simulation)
    const migrated = migratePayload({
      topologyData: payload.topologyData,
      ruleData: payload.ruleData,
      version: payload.version,
    })

    const network = rebuildTopology(migrated.topologyData)
    const { ruleSets, odMatrix, vehicleMix, pendingLaneArrows } = rebuildRules(migrated.ruleData)
    const arrowConflicts = pendingLaneArrows.filter(rule => {
      const arrow = network.laneArrows.get(laneArrowKey(rule))
      if (!arrow) return false
      const directions = new Set(arrow.allowedDirections)
      return (arrow.isManualOverride ?? true) !== rule.isManualOverride ||
        directions.size !== new Set(rule.allowedDirections).size ||
        rule.allowedDirections.some(direction => !directions.has(direction))
    })

    const requiresMeshRebuild = migrated.topologyData.segments.length > 0

    return {
      network,
      sceneSettings: readSceneSettings(payload.topologyData?.sceneSettings, network.segments),
      environment,
      simulation,
      ruleSets,
      odMatrix,
      vehicleMix,
      requiresMeshRebuild,
      // 拓扑里的箭头保留手动标记，仅用旧规则补缺。
      arrowConflicts,
      pendingLaneArrows: pendingLaneArrows.filter(arrow => !network.laneArrows.has(laneArrowKey(arrow))),
    }
  }
}
