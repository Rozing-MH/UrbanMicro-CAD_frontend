// 轨迹仍按车型着色，车漆仅供小客车模型使用。索引 0 兼容未提供配色的旧帧。
export const CAR_PAINTS = [
  0x4fc3f7, 0xf2f3ef, 0xcd3743, 0xaebfce, 0x21b691, 0xe9c984,
  0x5375da, 0xfc8650, 0x68788b, 0xfdfbfa, 0xb881cb, 0x2ecdd4,
] as const

// 使用稳定的车辆 ID，避免前车离场、换道或重排实例时变色。不消耗仿真随机数。
export function carPaintIndex(id:string) {
  let key=0
  for (let i=0;i<id.length;i++) key=(key*31+id.charCodeAt(i))>>>0
  return key%CAR_PAINTS.length
}
