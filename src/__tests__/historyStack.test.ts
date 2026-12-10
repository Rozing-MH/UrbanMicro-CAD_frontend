import { HistoryStack } from '@/commands/HistoryStack'
import type { ICommand } from '@/types/commands'

interface CommandBehavior {
  execute?: () => void | Promise<void>
  undo?: () => void
}

class TrackedCommand implements ICommand {
  readonly timestamp = Date.now()
  executeCalls = 0
  undoCalls = 0
  private readonly description: string
  private readonly behavior: CommandBehavior

  constructor(description = 'test-command', behavior: CommandBehavior = {}) {
    this.description = description
    this.behavior = behavior
  }

  execute(): void | Promise<void> {
    this.executeCalls++
    return this.behavior.execute?.()
  }

  undo(): void {
    this.undoCalls++
    this.behavior.undo?.()
  }

  getDescription(): string {
    return this.description
  }
}

describe('HistoryStack', () => {
  let stack: HistoryStack
  let sessionId: number

  beforeEach(() => {
    stack = new HistoryStack()
    sessionId = stack.startSession()
  })

  it('executes a command and exposes it for undo', async () => {
    const command = new TrackedCommand('draw')
    await stack.execute(command, sessionId)

    expect(command.executeCalls).toBe(1)
    expect(stack.canUndo()).toBe(true)
    expect(stack.canRedo()).toBe(false)
    expect(stack.getDescription()).toBe('draw')
  })

  it('undo calls command.undo and redo re-executes it', async () => {
    const command = new TrackedCommand()
    await stack.execute(command, sessionId)

    await stack.undo(sessionId)
    expect(command.undoCalls).toBe(1)
    expect(stack.canUndo()).toBe(false)
    expect(stack.canRedo()).toBe(true)

    await stack.redo(sessionId)
    expect(command.executeCalls).toBe(2)
    expect(stack.canUndo()).toBe(true)
    expect(stack.canRedo()).toBe(false)
  })

  it('clears the redo branch when a new command is executed after undo', async () => {
    const first = new TrackedCommand('first')
    const second = new TrackedCommand('second')
    await stack.execute(first, sessionId)
    await stack.undo(sessionId)

    await stack.execute(second, sessionId)
    expect(stack.canRedo()).toBe(false)
    expect(stack.getDescription()).toBe('second')
  })

  it('caps history at 50 entries and drops the oldest command', async () => {
    for (let i = 0; i < 55; i++) {
      await stack.execute(new TrackedCommand(`cmd-${i}`), sessionId)
    }
    expect(stack.getDescription()).toBe('cmd-54')

    for (let i = 0; i < 50; i++) {
      await stack.undo(sessionId)
    }
    // Oldest 5 commands (cmd-0..cmd-4) were dropped, so 50 undos exhaust the stack.
    expect(stack.canUndo()).toBe(false)
    expect(stack.getDescription()).toBe('')
  })

  it('rolls back a command whose execute throws synchronously', async () => {
    const command = new TrackedCommand('boom', {
      execute: () => {
        throw new Error('execute failed')
      },
    })

    await expect(stack.execute(command, sessionId)).rejects.toThrow('execute failed')
    expect(command.undoCalls).toBe(1)
    expect(stack.canUndo()).toBe(false)
  })

  it('rolls back a command whose async execute rejects', async () => {
    const command = new TrackedCommand('async-boom', {
      execute: async () => {
        throw new Error('async failed')
      },
    })

    await expect(stack.execute(command, sessionId)).rejects.toThrow('async failed')
    expect(command.undoCalls).toBe(1)
    expect(stack.canUndo()).toBe(false)
  })

  it('supports successful async commands', async () => {
    const command = new TrackedCommand('async-ok', { execute: async () => {} })
    await stack.execute(command, sessionId)

    expect(stack.canUndo()).toBe(true)
    await stack.undo(sessionId)
    expect(command.undoCalls).toBe(1)
  })

  it('rolls back and keeps the undo pointer when redo fails', async () => {
    const command = new TrackedCommand('redo-fail')
    await stack.execute(command, sessionId)
    await stack.undo(sessionId)
    expect(stack.canRedo()).toBe(true)

    command.execute = () => {
      throw new Error('redo failed')
    }

    await expect(stack.redo(sessionId)).rejects.toThrow('redo failed')
    expect(command.undoCalls).toBe(2)
    expect(stack.canRedo()).toBe(true)
  })

  it('ignores commands when no session is active', async () => {
    const isolated = new HistoryStack()
    const command = new TrackedCommand()

    await isolated.execute(command, 99)
    expect(command.executeCalls).toBe(0)
    expect(isolated.canUndo()).toBe(false)
  })

  it('ignores commands after the session has ended', async () => {
    stack.endSession(sessionId)
    expect(stack.isSessionActive(sessionId)).toBe(false)

    const command = new TrackedCommand()
    await stack.execute(command, sessionId)
    expect(command.executeCalls).toBe(0)
    expect(stack.canUndo()).toBe(false)
  })

  it('notifies onChange and onMutation listeners', async () => {
    const changes: Array<[number, number]> = []
    let mutations = 0
    stack.setOnChange((pointer, length) => changes.push([pointer, length]))
    stack.setOnMutation(() => mutations++)

    await stack.execute(new TrackedCommand(), sessionId)
    expect(changes).toEqual([[0, 1]])
    expect(mutations).toBe(1)

    await stack.undo(sessionId)
    expect(changes).toEqual([
      [0, 1],
      [-1, 1],
    ])
    expect(mutations).toBe(2)
  })

  it('clear resets history and notifies change listeners', async () => {
    const changes: Array<[number, number]> = []
    stack.setOnChange((pointer, length) => changes.push([pointer, length]))
    await stack.execute(new TrackedCommand(), sessionId)

    stack.clear()
    expect(stack.canUndo()).toBe(false)
    expect(stack.canRedo()).toBe(false)
    expect(changes).toEqual([
      [0, 1],
      [-1, 0],
    ])
  })

  it('serializes concurrent async commands in execution order', async () => {
    const order: string[] = []
    const makeCommand = (name: string) =>
      new TrackedCommand(name, {
        execute: async () => {
          await Promise.resolve()
          order.push(name)
        },
      })

    await Promise.all([
      stack.execute(makeCommand('a'), sessionId),
      stack.execute(makeCommand('b'), sessionId),
      stack.execute(makeCommand('c'), sessionId),
    ])

    expect(order).toEqual(['a', 'b', 'c'])
    expect(stack.getDescription()).toBe('c')
  })
})
