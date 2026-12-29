import type { Point2D } from '@/types/road-network'
import type { RoadSection } from './roadElevation'

// 从切面沿指定方向走圆弧到公共切点。弧心角等于弦与切线夹角的两倍。
function arcTo(p:RoadSection,heading:number,join:Point2D) {
  const dx=join.x-p.x,dy=join.y-p.y
  const x=dx*Math.cos(heading)+dy*Math.sin(heading)
  const y=dy*Math.cos(heading)-dx*Math.sin(heading)
  if (x<0 || Math.hypot(x,y)<1e-5) return
  const turn=2*Math.atan2(y,x)
  const curvature=2*y/(x*x+y*y)
  const length=Math.abs(turn)<1e-7 ? x : turn/curvature
  function at(s:number,sign:number) {
    const angle=heading+s*curvature
    const half=s*curvature/2
    const chord=Math.abs(half)<1e-7 ? s : 2*Math.sin(half)/curvature
    return {x:p.x+chord*Math.cos(heading+half),y:p.y+chord*Math.sin(heading+half),
      nx:-sign*Math.sin(angle),ny:sign*Math.cos(angle)}
  }
  return {length,curvature,at}
}

/** 两个圆弧分别与起终断面相切，交接处共享一条切线。保留原里程，按实际弧长分配采样。 */
export function rampBiarc(a:RoadSection,b:RoadSection,width:number,clear:(s:RoadSection)=>boolean,
  betweenMouths=false) {
  const u=Math.atan2(-a.nx,a.ny),v=Math.atan2(-b.nx,b.ny)
  const dx=b.x-a.x,dy=b.y-a.y,d2=dx*dx+dy*dy
  // 两端切线同向而横移大于前进距离时，共切双弧会转过 90° 再倒退。
  // 在两个四分之一圆之间插入直线，半径由实际可用的前进距离决定。
  const advance=dx*Math.cos(u)+dy*Math.sin(u), lateral=dy*Math.cos(u)-dx*Math.sin(u)
  const excess=Math.abs(lateral)-advance
  const straight=betweenMouths && Math.cos(u-v)>1-1e-10 && advance>0 && excess>1e-6 ? excess : 0
  const sx=-Math.sin(u)*Math.sign(lateral)*straight, sy=Math.cos(u)*Math.sign(lateral)*straight
  let best:RoadSection[] | undefined
  let peak=.99
  // 两个切线交点到公共切点的距离为 d 和 r*d。两点间距等于 (1+r)*d，
  // 解正根得到接点，按峰值曲率从可行解里择优。比例成倒数对，反画时也能得到同一条弧。
  for (const r of [1,.8,1.25,.6,1/.6,.5,2,.4,2.5,.3,1/.3,.2,5,.1,10]) {
    if (straight && r!==1) break
    const q=dx*(Math.cos(u)+r*Math.cos(v))+dy*(Math.sin(u)+r*Math.sin(v))
    const denom=q+Math.sqrt(q*q+2*r*(1-Math.cos(u-v))*d2)
    if (denom<1e-8) continue
    const d=d2/denom
    const join={x:a.x+(dx+r*d*(Math.cos(u)-Math.cos(v)))/(1+r),
      y:a.y+(dy+r*d*(Math.sin(u)-Math.sin(v)))/(1+r)}
    const first=arcTo(a,u,{x:join.x-sx/2,y:join.y-sy/2})
    const last=arcTo(b,v+Math.PI,{x:join.x+sx/2,y:join.y+sy/2})
    if (!first || !last) continue
    const ratio=width*Math.max(Math.abs(first.curvature),Math.abs(last.curvature))
    if (ratio>=peak) continue
    const length=first.length+straight+last.length
    const rows=[a]
    let start=0
    for (const arc of [first,last]) {
      if (arc===last && straight) {
        const entry=rows.at(-1)!
        const steps=Math.min(256,Math.ceil(straight/.6))
        for (let j=1;j<=steps;j++) {
          const t=j/steps
          rows.push({...entry,x:entry.x+t*sx,y:entry.y+t*sy,arc:a.arc+(b.arc-a.arc)*(start+t*straight)/length})
        }
        start+=straight
      }
      const count=Math.min(256,Math.max(4,Math.ceil(arc.length*Math.max(1/.6,Math.abs(arc.curvature)*24))))
      for (let i=1;i<=count;i++) {
        const s=arc.length*i/count
        if (arc===last && i===count) rows.push(b)
        else rows.push({...(arc===first?first.at(s,1):last.at(last.length-s,-1)),
          arc:a.arc+(b.arc-a.arc)*(start+s)/length,z:0})
      }
      start+=arc.length
    }
    if (!rows.every(clear)) continue
    peak=ratio
    best=rows
  }
  return best
}
