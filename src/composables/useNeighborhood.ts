import * as THREE from 'three'
import type { Ref } from 'vue'
import type { RoadNode, RoadSegment } from '@/types/road-network'
import { districtNames, neighborhood } from '@/services/neighborhood'
import { riverInset } from '@/services/river'
import type { River } from '@/services/sceneSettings'
import { roadSections } from '@/services/roadElevation'
import { areaAnchors, type Environment } from '@/services/environment'
import type { EnvironmentRaster } from '@/services/environmentRaster'

// 所有楼栋共享一个实例网格。按屏幕像素平滑轮廓，远景逐渐淡出楼层细节。
function buildingMaterial() {
  return new THREE.ShaderMaterial({
    transparent:true, depthWrite:false,
    vertexShader: `
      varying vec2 face;
      varying vec2 size;
      varying vec3 surface;
      varying float range;
      void main() {
        vec3 extent = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
        size = abs(normal.y) > 0.5 ? extent.xz : vec2(abs(normal.x) > 0.5 ? extent.z : extent.x, extent.y);
        face = uv;
        surface = normal;
        vec4 view = modelViewMatrix * instanceMatrix * vec4(position, 1.);
        range = -view.z;
        gl_Position = projectionMatrix * view;
      }
    `,
    fragmentShader: `
      varying vec2 face;
      varying vec2 size;
      varying vec3 surface;
      varying float range;
      void main() {
        vec2 pixel = max(fwidth(face),vec2(0.00001));
        vec2 border = min(face,1.-face)/pixel;
        float rim = 1.-smoothstep(0.12,1.15,min(border.x,border.y));
        float roof = max(0.,surface.y);
        float light = 0.35 + dot(surface,vec3(0.24,0.,0.11));
        float level = mix(face.y,1.,roof);
        vec3 blue = mix(vec3(.006,.045,.135),vec3(.022,.215,.52),level);
        blue *= 0.53 + light;
        blue = mix(blue,vec3(.055,.28,.52),roof);
        vec2 cells = vec2(floor(size.x/2.4),size.y/3.);
        vec2 panel = abs(fract(face*cells)-.5);
        float detail = (1.-roof)*(1.-smoothstep(.10,.32,max(pixel.x*cells.x,pixel.y*cells.y)));
        float glass = (1.-smoothstep(.37,.45,panel.x))*(1.-smoothstep(.24,.32,panel.y));
        blue += detail*glass*vec3(.012,.06,.095);
        vec2 inset = min(face,1.-face)*size;
        float seam = abs(min(inset.x,inset.y)-.7);
        float feather = max(pixel.x*size.x,pixel.y*size.y);
        blue += roof*(1.-smoothstep(.02,.02+feather,seam))*(1.-smoothstep(.1,.5,feather))*vec3(.04,.13,.18);
        float edge = rim * (0.30+0.70*level) * (1.-.55*smoothstep(.035,.16,max(pixel.x,pixel.y)));
        blue = mix(blue,vec3(.17,.59,.96),edge);
        float alpha = .38 + .14*level + .08*roof + .24*edge;
        gl_FragColor = vec4(blue,alpha*smoothstep(3.,18.,range));
        #include <colorspace_fragment>
      }
    `,
  })
}

function districtLabel(name:string, manual=false, water=false) {
  const c = document.createElement('canvas')
  const chars = Array.from(name)
  const lines = chars.length>12 ? [chars.slice(0,12).join(''),chars.slice(12).join('')] : [name]
  c.width = Math.max(320,Math.min(12,chars.length)*53+40)
  c.height = lines.length===1 ? 96 : 148
  const ctx = c.getContext('2d')!
  ctx.fillStyle = water ? 'rgba(4,49,69,.88)' : 'rgba(16,32,56,.88)'
  ctx.beginPath()
  ctx.roundRect(6,6,c.width-12,c.height-12,22)
  ctx.fill()
  ctx.lineWidth = 3
  ctx.strokeStyle = water ? '#58ddff' : manual ? '#8cddbb' : 'rgba(107,188,255,.7)'
  ctx.stroke()
  ctx.font = 'bold 50px "Microsoft YaHei",sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#deeff1'
  lines.forEach((line,i)=>ctx.fillText(line,c.width/2,51+i*52,c.width-30))
  const map = new THREE.CanvasTexture(c)
  map.colorSpace = THREE.SRGBColorSpace
  const label = new THREE.Mesh(new THREE.PlaneGeometry(),new THREE.MeshBasicMaterial({map,transparent:true,depthWrite:false}))
  label.renderOrder = 1
  label.name = name
  label.userData.district = true
  label.userData.manual = manual
  return label
}

// 楼脚接触阴影随街区显隐。整批共用一次绘制，避开实时阴影贴图的覆盖范围限制。
function buildingShadows(count: number) {
  const material = new THREE.ShaderMaterial({
    transparent:true, depthWrite:false,
    vertexShader:`
      varying vec2 footprint;
      void main() {
        footprint = uv*2.-1.;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position,1.);
      }
    `,
    fragmentShader:`
      varying vec2 footprint;
      void main() {
        vec2 edge = smoothstep(vec2(.38),vec2(1.),abs(footprint));
        gl_FragColor = vec4(.002,.005,.011,.52*(1.-edge.x)*(1.-edge.y));
        #include <colorspace_fragment>
      }
    `,
  })
  const shadows = new THREE.InstancedMesh(new THREE.PlaneGeometry().rotateX(-Math.PI/2),material,count)
  shadows.name = 'building-shadows'
  shadows.renderOrder = -1
  return shadows
}

// 按桥面实际宽度和高程投影，主桥和骑行道合批，沿两侧和岸线淡出。
function bridgeShadows(roads:Iterable<RoadSegment>,river:River) {
  const positions:number[]=[], colors:number[]=[], indices:number[]=[]
  for (const road of roads) {
    if (road.elevation?.mode!=='BRIDGE' || !road.centerLine.some(p=>riverInset(river,p)>0)) continue
    const half=road.profile.totalWidth/2
    for (const [i,section] of roadSections(road.centerLine,road.elevation).entries()) {
      const {x,y,nx,ny,z}=section
      const shift=Math.max(0,z)*.5
      const alpha=THREE.MathUtils.smoothstep(riverInset(river,section),0,20)*Math.min(.46,shift*.15)
      const base=positions.length/3
      for (const [j,d] of [half+4,half*.7,-half*.7,-half-4].entries()) {
        positions.push(x-shift+d*nx,0,y-shift+d*ny)
        colors.push(.001,.006,.016,j===0 || j===3?0:alpha)
        if (i && j) {
          const k=base+j
          indices.push(k-5,k-1,k-4,k-4,k-1,k)
        }
      }
    }
  }
  if (!indices.length) return
  const geometry=new THREE.BufferGeometry()
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3))
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,4))
  geometry.setIndex(indices)
  const mesh=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({vertexColors:true,transparent:true,depthWrite:false}))
  mesh.name='bridge-shadows'
  mesh.renderOrder=-1
  return mesh
}

export function useNeighborhood(scene: Ref<THREE.Scene|null>) {
  const group = new THREE.Group()
  group.name = 'neighborhood'
  const labels: ReturnType<typeof districtLabel>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear() {
    clearTimeout(timer)
    group.removeFromParent()
    for(const obj of group.children) {
      if (obj instanceof THREE.Mesh) {
        if (obj instanceof THREE.InstancedMesh) obj.dispose()
        obj.geometry.dispose()
        obj.material.map?.dispose()
        obj.material.dispose()
      }
    }
    group.clear()
    labels.length = 0
  }

  function populate(nodes: Map<string,RoadNode>, segments: Map<string,RoadSegment>,layer:Environment,map:EnvironmentRaster,river?:River) {
    const lots = neighborhood(nodes.values(),segments.values(),river,map,layer.autoBuildings)
    if (!scene.value || (!lots.length && !layer.areas.length && !river)) return
    const anchors = areaAnchors(layer)
    for (const area of layer.areas) {
      const {x,y} = anchors.get(area.id)!
      const label = districtLabel(area.name,true,area.kind==='RIVER')
      label.position.set(x,area.kind==='RIVER' ? 2 : 24,y)
      labels.push(label)
      group.add(label)
    }
    scene.value.add(group)
    const bridge = river && bridgeShadows(segments.values(),river)
    if (bridge) group.add(bridge)
    if (!lots.length) return
    const matrix = new THREE.Matrix4()
    const buildings = new THREE.InstancedMesh(new THREE.BoxGeometry(),buildingMaterial(),lots.length)
    buildings.name = 'buildings'
    const shadows = buildingShadows(lots.length)
    group.add(shadows,buildings)
    for (const [i,lot] of lots.entries()) {
      const {x,y:z,width:w,depth:d,height:h} = lot
      buildings.setMatrixAt(i,matrix.makeScale(w,h,d).setPosition(x,h/2,z))
      shadows.setMatrixAt(i,matrix.makeScale(w+8,1,d+8).setPosition(x,0,z))
    }
    // 优先在街区内部放置名称，避免由道路遍历顺序决定标签落点。
    const names = new Set<string>()
    for (const {x,y:z,height:h,district,painted} of lots.sort((a,b)=>a.centerDistance-b.centerDistance)) {
      if (painted) continue
      const name = districtNames[district]
      if (names.size>=6 || names.has(name) || labels.some(l=>Math.hypot(x-l.position.x,z-l.position.z)<132)) continue
      const label = districtLabel(name)
      label.position.set(x,h+6,z)
      labels.push(label)
      group.add(label)
      names.add(name)
    }
  }

  function schedule(nodes:Map<string,RoadNode>,segments:Map<string,RoadSegment>,show:boolean,layer:Environment,map:EnvironmentRaster,river?:River) {
    clear()
    if (show && (segments.size || map)) timer = setTimeout(()=>populate(nodes,segments,layer,map,river),180)
  }

  const projected = new THREE.Vector3()
  function update(camera:THREE.Camera|null) {
    if (!camera) return
    for (const label of labels) {
      const distance = label.position.distanceTo(camera.position)
      label.quaternion.copy(camera.quaternion)
      projected.copy(label.position).applyMatrix4(camera.matrixWorldInverse)
      const depth = -projected.z
      const {width:w,height:h} = label.material.map!.image
      const size = label.userData.manual ? Math.min(150,depth*.14) : Math.min(54,depth*.105)
      const width = size*w/320, height = size*h/320
      projected.applyMatrix4(camera.projectionMatrix)
      const scale = camera.projectionMatrix.elements
      label.visible = (label.userData.manual ? distance>20 && distance<3000 : distance>65 && distance<1400) && depth>0 &&
        Math.abs(projected.x)+width*.5*scale[0]/depth<1 &&
        Math.abs(projected.y)+height*.5*scale[5]/depth<1
      if (label.visible) label.scale.set(width,height,1)
    }
  }
  return {schedule,update,clear,group}
}
