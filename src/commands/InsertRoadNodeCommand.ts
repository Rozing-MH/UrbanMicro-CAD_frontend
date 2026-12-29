import type { ICommand } from '@/types/commands'
import type { Point2D, RoadNetwork } from '@/types/road-network'
import type { SegmentRules } from '@/types/traffic-rule'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { captureRoadNetwork, planInsertNode } from './roadDrawTopology'
import { migrateSplitRules } from './splitRoadRules'

type Snapshot = { network: RoadNetwork; rules: SegmentRules }

export class InsertRoadNodeCommand implements ICommand {
  readonly timestamp = Date.now()
  private before?: Snapshot
  private after?: Snapshot

  constructor(private hostId: string, private point: Point2D, readonly nodeId: string, private genId: () => string) {}

  execute() {
    const road = useRoadNetworkStore()
    const before = { network: captureRoadNetwork(road), rules: useTrafficRuleStore().captureSegmentRules() }
    if (!this.after) {
      const plan = planInsertNode(before.network, this.hostId, this.point, this.nodeId, this.genId)
      this.after = { network: plan.network, rules: migrateSplitRules(before.network, plan, before.rules) }
    }
    this.before = before
    this.apply(this.after)
    road.selectNode(this.nodeId)
  }

  private apply(snapshot: Snapshot) {
    const road = useRoadNetworkStore()
    road.clearSelection()
    road.restoreNetwork(snapshot.network)
    useTrafficRuleStore().restoreSegmentRules(snapshot.rules)
  }

  undo() {
    if (this.before) this.apply(this.before)
  }

  getDescription() { return '添加道路节点' }
}
