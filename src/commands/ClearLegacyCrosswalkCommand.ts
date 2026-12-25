import type { ICommand } from '@/types/commands'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'

export class ClearLegacyCrosswalkCommand implements ICommand {
  readonly timestamp = Date.now()
  constructor(private nodeId: string) {}

  execute() { useTrafficRuleStore().setLegacyCrosswalk(this.nodeId, false) }
  undo() { useTrafficRuleStore().setLegacyCrosswalk(this.nodeId, true) }
  getDescription() { return '关闭未指定方位的人行横道' }
}
