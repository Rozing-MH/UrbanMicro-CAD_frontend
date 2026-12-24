/** 画路规划和几何切分共用的失败原因，命令失败前不写入 Store。 */
export type RoadDrawTopologyErrorCode = 'HOST_CHANGED' | 'SPLIT_TOO_CLOSE' | 'TOPOLOGY_INVALID' | 'JUNCTION_LIMIT'

export class RoadDrawTopologyError extends Error {
  constructor(readonly code: RoadDrawTopologyErrorCode, message: string) {
    super(message)
    this.name = 'RoadDrawTopologyError'
  }
}

export const MAX_JUNCTION_ARMS = 6
export const JUNCTION_LIMIT_MESSAGE = `路口过于复杂，单个节点最多连接 ${MAX_JUNCTION_ARMS} 条路段`
