import * as THREE from 'three'
import { VEHICLE_SPECS, type VehicleType } from '@/types/simulation'
import { coloredParts } from './modelGeometry'

// +Z 为车头，路面在 -0.7 m。车身、玻璃、车灯和轮毂共用一次实例绘制。
export function vehicleGeometry(type: VehicleType, paint: number, spec = VEHICLE_SPECS[type]) {
  const {width:w,length:l} = spec
  const {add,build} = coloredParts()
  const painted:{start:number,count:number}[]=[]
  const glass = 0x203a51, trim = 0x283642, silver = 0xb6c4ce
  function box(color:number, width:number,height:number,length:number,x:number,y:number,z:number) {
    return add(new THREE.BoxGeometry(width,height,length).translate(x,y,z),color)
  }
  if (type === 'BIKE') {
    // 车架、前叉、车把与骑手。
    const bar = (color:number,y:number,z:number,h:number,pitch:number,r=.038) =>
      add(new THREE.CylinderGeometry(r,r,h,8).rotateX(pitch).translate(0,y,z),color)
    bar(paint,-.18,0,1.22,1.2)
    bar(trim,-.09,.53,.72,-.22)
    bar(trim,-.14,-.38,.7,.65)
    box(silver,.55,.05,.05,0,.24,.45)
    box(trim,.22,.07,.29,0,.12,-.2)
    bar(paint,.37,-.06,.57,.5,.17)
    add(new THREE.SphereGeometry(.155,10,8).translate(0,.75,.15),0xf3edda)
    for (const side of [-1,1]) {
      add(new THREE.CylinderGeometry(.055,.055,.51,6).rotateX(-.9).translate(.16*side,.41,.27),paint)
      add(new THREE.CylinderGeometry(.08,.08,.54,6).rotateX(-.25).translate(.12*side,-.1,-.06),trim)
    }
    return build()
  }
  const car = type==='CAR', truck = type==='TRUCK'
  const base = car ? .68 : 1.02
  box(trim,w*.86,.19,l*.94,0,-.385,0)
  if (car) {
    const body = new THREE.BoxGeometry(w-.05,base,l-.08,4,2,8)
    const panel = body.attributes.position
    for (let i=0;i<panel.count;i++) {
      const x = panel.getX(i), y = panel.getY(i), z = panel.getZ(i)
      const corner = Math.abs(x)>.8 && Math.abs(z)>2
      const taper = y>0 ? .94 : y<0 ? .96 : 1
      const drop = y>0 ? Math.max(0,z-1)*.09+Math.max(0,-z-1.6)*.08 : 0
      panel.setXYZ(i,x*taper*(corner ? .86 : 1),y-drop,z*(corner ? .95 : 1))
    }
    body.computeVertexNormals()
    painted.push(add(body.translate(0,-.33+base/2,0),paint))
    // 收窄车顶，前后风挡斜率不同；车头留出更长的引擎盖。
    const windows = new THREE.BoxGeometry(w-.17,.52,l*.73)
    const p = windows.attributes.position
    for (let i=0;i<p.count;i++) if (p.getY(i)>0) {
      p.setXYZ(i,p.getX(i)*.84,p.getY(i),p.getZ(i)*.62-.09)
    }
    windows.computeVertexNormals()
    add(windows.translate(0,.60,-.16),glass)
    painted.push(box(paint,(w-.17)*.86,.085,l*.46,0,.89,-.25))
    for (const side of [-1,1]) {
      add(new THREE.BoxGeometry(.065,.54,.10).rotateZ(side*.245).translate(side*.75,.61,-.18),trim)
      painted.push(box(paint,.15,.105,.19,side*.84,.43,.93))
    }
    box(trim,.85,.17,.06,0,-.12,l/2-.03)
    box(silver,.68,.045,.04,0,.045,l/2-.02)
    box(trim,1.35,.06,.04,0,-.235,l/2-.021)
    box(trim,1.42,.055,.04,0,-.21,-l/2+.021)
    box(silver,.46,.13,.055,0,-.10,-l/2+.03)
  } else if (truck) {
    box(paint,w-.05,base,l-.08,0,-.33+base/2,0)
    box(0xd6dfe7,w-.09,2.12,l-2.8,0,1.6,-1.3)
    box(paint,w-.08,.6,2.36,0,.87,l/2-1.28)
    box(glass,w-.16,.78,2.2,0,1.55,l/2-1.22)
    box(paint,w-.12,.22,2.4,0,2.04,l/2-1.27)
    box(trim,1.6,.45,.055,0,.26,l/2-.03)
    for (const x of [-.6,.6]) box(silver,.06,2,.06,x,1.6,-l/2+.08)
  } else {
    box(paint,w-.05,base,l-.08,0,-.33+base/2,0)
    const height = type==='TRAM' ? 1.65 : 1.32
    box(glass,w-.07,height,l-.14,0,.68+height/2,0)
    box(paint,w-.05,.23,l-.12,0,.78+height,0)
    const bays = Math.round(l/1.6)
    for(let i=1;i<bays;i++) box(trim,w-.04,height,.09,0,.68+height/2,l*(i/bays-.5))
    for (const side of [-1,1]) box(silver,w*.62,.16,2,0,.96+height,side*l*.23)
  }
  for (const side of [-1,1]) {
    box(0xfff6cf,w*.24,.145,.064,side*w*.325,.13,l/2-.032)
    box(0xf12e29,w*.24,.17,.064,side*w*.325,.15,-l/2+.032)
    for (const z of [-l*.34,l*.34]) {
      add(new THREE.CylinderGeometry(.166,.166,.03,10).rotateZ(Math.PI/2).translate(side*w/2,-.4,z),silver)
    }
  }
  const geometry=build()
  if (car) {
    const mask=new Uint8Array(geometry.attributes.position.count)
    for (const {start,count} of painted) mask.fill(1,start,start+count)
    geometry.setAttribute('bodyPaint',new THREE.BufferAttribute(mask,1))
  }
  return geometry
}
