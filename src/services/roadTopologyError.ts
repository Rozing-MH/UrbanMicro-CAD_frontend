/** 画路规划和几何切分共用的失败原因，命令失败前不写入 Store。 */
export type RoadDrawTopologyErrorCode = 'HOST_CHANGED' | 'SPLIT_TOO_CLOSE' | 'TOPOLOGY_INVALID' | 'JUNCTION_LIMIT'

export class RoadDrawTopologyError extends Error {
  constructor(readonly code: RoadDrawTopologyErrorCode, message: string) {
    super(message)
    this.name = 'RoadDrawTopologyError'
  }
}
