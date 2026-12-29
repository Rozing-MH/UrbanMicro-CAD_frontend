import type { ICommand } from '@/types/commands'
import type { JunctionLine, RoadNode } from '@/types/road-network'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'

type Edit = { add: JunctionLine } | { erase: number } | { hideStraight: boolean }

export class SetJunctionMarkingsCommand implements ICommand {
  readonly timestamp = Date.now()
  private before?: RoadNode
  constructor(private nodeId: string, private edit: Edit) {}

  execute() {
    const road = useRoadNetworkStore()
    const node = road.getNode(this.nodeId)
    if (!node || node.connectedSegmentIds.length < 2) throw new Error('路口已变化，请重新选择')
    const next = { ...node }
    const edit = this.edit
    if ('hideStraight' in edit) {
      if (edit.hideStraight) next.hideStraightGuides = true
      else delete next.hideStraightGuides
    } else {
      const lines = node.junctionLines?.slice() ?? []
      if ('add' in edit) lines.push(edit.add)
      else {
        if (!lines[edit.erase]) throw new Error('该标线已变化，请重新选择')
        lines.splice(edit.erase,1)
      }
      if (lines.length) next.junctionLines = lines
      else delete next.junctionLines
    }
    this.before = node
    this.apply(next)
  }

  private apply(node: RoadNode) {
    useRoadNetworkStore().applyNodeChanges({ nodes: new Map([[node.id,node]]), segments: new Map() })
  }

  undo() {
    if (this.before) this.apply(this.before)
    this.before = undefined
  }

  getDescription() { return '编辑路口标线' }
}
