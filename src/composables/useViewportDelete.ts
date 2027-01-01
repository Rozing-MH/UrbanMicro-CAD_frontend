import type { DeleteTargets } from '@/commands/deleteRoadCommand'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'

interface DeleteActions {
  signal(): void
  environment(): void
  stepBack(): void
  roadBlocked(): boolean
  requestRoadDelete(targets: DeleteTargets): void
}

// 灯和街区删除后可能仍选中道路。即使当前没有可删对象，也由对应工具消费按键。
export function useViewportDelete(actions: DeleteActions) {
  const editor = useEditorStateStore()
  const road = useRoadNetworkStore()
  return function handleDelete(event: KeyboardEvent): boolean {
    if (event.key !== 'Delete' && event.key !== 'Backspace') return false
    event.preventDefault()
    if (editor.activeTool === 'ROAD_DRAW' && event.key === 'Backspace') {
      actions.stepBack()
    } else if (!event.repeat) {
      if (editor.activeTool === 'TRAFFIC_LIGHT') actions.signal()
      else if (editor.activeTool === 'ENVIRONMENT') actions.environment()
      else if (!actions.roadBlocked()) {
        actions.requestRoadDelete({
          segmentIds: [...road.selectedSegmentIds], nodeIds: [...road.selectedNodeIds],
        })
      }
    }
    return true
  }
}
