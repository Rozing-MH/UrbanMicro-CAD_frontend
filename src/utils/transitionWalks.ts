import { Vector3 } from 'three'
import { transitionRows, type Transition } from '@/services/rampTransition'

// 外缘随渐变车道展开，内侧在分岔末端形成导流区。路缘、白线与铺装共用采样。
export function transitionWalks(fork: Transition, median: number) {
  const walks: number[] = [], curbs: number[] = [], edges: number[] = [], yellow: number[] = []
  const corners: Vector3[][] = []
  for (const side of [-1,1]) {
    const rows = transitionRows(fork,side)
    // 按 arms 的周向顺序保留外弧、匝道内缘到主线间的导流端。切口本身保持开放。
    const outer = rows.map(r => new Vector3(...r.point(r.outer)))
    const last = rows.at(-1)!
    // 仅在主路和匝道之间的窄缝收圆，避免护栏端头横切出入口。
    const radius = (last.inner-fork.through.width)/2
    const axis = new Vector3(...last.point(0)).sub(new Vector3(...rows[0].point(0))).normalize()
    const nose = Array.from({length:9},(_,k) => {
      const angle = Math.PI*k/8
      const d = fork.through.width + radius*(1+Math.cos(angle))
      return new Vector3(...last.point(d)).addScaledVector(axis,-radius*Math.sin(angle))
    })
    if (side < 0) corners.push(outer,nose)
    else corners.push(nose.reverse(),outer.reverse())
    type Row = typeof rows[number]
    for (let i=1;i<rows.length;i++) {
      const a = rows[i-1], b = rows[i]
      const strip = (out: number[], slice: (row: Row)=>number[][]) => {
        const [p,q] = slice(a), [r,s] = slice(b)
        const face = [p,q,r,r,q,s]
        out.push(...(side>0 ? face : face.reverse()).flat())
      }
      const {edge} = fork
      strip(yellow,({point})=>[point(median/2,.035),point(median/2+.15,.035)])
      strip(edges,({point,border})=>[point(border-.15,.035),point(border,.035)])
      strip(curbs,({point,border,t})=>[point(border,.15*(1-t)),point(border+.18*(1-t)**2,.15*(1-t))])
      strip(walks,({point,border,outer,t})=>[point(border+.18*(1-t)**2,.15*(1-t)),point(outer,.15*(1-t))])
      if (a.t >= .15 && (i%5<2 || a.t>=.7)) {
        strip(edges,({point})=>[point(edge-.15,.035),point(edge,.035)])
      }
      if (a.t>=.7) {
        // 在导流鼻与匝道内缘相切，避免白线在护栏端头折向。
        const nose = ({t}:Row) => {
          const u = (t-.7)/.3
          return u*(2-u)
        }
        strip(edges,row=>{
          const d = edge+(row.inner-edge)*nose(row)
          return [row.point(d,.035),row.point(d+.15,.035)]
        })
        strip(walks,row=>[row.point(edge,.15*nose(row)),row.point(edge+(fork.through.width-edge)*nose(row),.15*nose(row))])
      }
    }
  }
  return {walks,curbs,edges,yellow,corners}
}
