import type { ICommand } from '@/types/commands'
import type { Environment } from '@/services/environment'
import type { useProjectStore } from '@/stores/projectStore'

export class EditEnvironmentCommand implements ICommand {
  readonly timestamp = Date.now()
  private applied = false

  constructor(
    private project: ReturnType<typeof useProjectStore>,
    private before: Environment,
    private after: Environment,
    private description: string,
  ) {}

  execute() {
    if (this.project.environment !== this.before) throw Error('环境已变化，请重试')
    this.project.setEnvironment(this.after)
    this.applied = true
  }

  undo() {
    if (this.applied) this.project.setEnvironment(this.before)
    this.applied = false
  }

  getDescription() { return this.description }
}
