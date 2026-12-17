/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<object, object, unknown>
  export default component
}

declare module 'clipper-lib' {
  /** clipper-lib 6.x 的整数点对象（不是 5.x 的 [x, y] 数组） */
  interface ClipperPoint {
    X: number
    Y: number
  }
  type ClipperPath = ClipperPoint[]
  type ClipperPaths = ClipperPath[]

  const ClipperLib: {
    Clipper: new () => {
      AddPath(path: ClipperPath, polyType: number, closed: boolean): void
      AddPaths(paths: ClipperPaths, polyType: number, closed: boolean): void
      Execute(
        clipType: number,
        solution: ClipperPaths,
        fillType?: number,
        subjFillType?: number
      ): boolean
    }
    ClipperOffset: new () => {
      AddPath(path: ClipperPath, joinType: number, endType: number): void
      AddPaths(paths: ClipperPaths, joinType: number, endType: number): void
      Execute(solution: ClipperPaths, delta: number): void
    }
    ClipType: { ctUnion: number; ctIntersection: number; ctDifference: number; ctXor: number }
    PolyType: { ptSubject: number; ptClip: number }
    PolyFillType: { pftEvenOdd: number; pftNonZero: number; pftPositive: number; pftNegative: number }
    JoinType: { jtSquare: number; jtRound: number; jtMiter: number }
    EndType: {
      etClosedPolygon: number
      etClosedLine: number
      etOpenButt: number
      etOpenSquare: number
      etOpenRound: number
    }
  }
  export = ClipperLib
}

declare module 'bezier-js' {
  export class Bezier {
    constructor(
      p1x: number, p1y: number,
      p2x: number, p2y: number,
      p3x: number, p3y: number,
      p4x?: number, p4y?: number
    )
    getLUT(steps?: number): Array<{ x: number; y: number }>
    get(t: number): { x: number; y: number }
    length(): number
    split(t: number): { left: Bezier; right: Bezier }
    tangent(t: number): { x: number; y: number }
    normal(t: number): { x: number; y: number }
    offset(d: number): Bezier[]
  }
}
