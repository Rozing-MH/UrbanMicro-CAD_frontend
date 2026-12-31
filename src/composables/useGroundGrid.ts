import * as THREE from 'three'
import { type Ref } from 'vue'
import { MAX_RIVER_SECTIONS, type River } from '@/services/sceneSettings'
import { riverAxis } from '@/services/river'
import { cellSize, type BrushMode } from '@/services/environment'
import type { EnvironmentRaster } from '@/services/environmentRaster'

// 固定纹理随世界坐标采样。多级纹理在俯瞰和贴地视角下滤掉过细的颗粒。
function groundNoise() {
  const size = 256
  const data = new Uint8Array(size*size)
  let seed = 19
  for (let i=0;i<data.length;i++) {
    seed = Math.imul(seed,1664525)+1013904223
    data[i] = seed >>> 24
  }
  const texture = new THREE.DataTexture(data,size,size,THREE.RedFormat)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  texture.magFilter = THREE.LinearFilter
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.generateMipmaps = true
  texture.needsUpdate = true
  return texture
}

// 屏幕四角还原世界视线，只随相机朝向变化。云层和地面共用同一张噪声纹理。
function skyMaterial(horizon: THREE.Color, grain: THREE.Texture) {
  return new THREE.ShaderMaterial({
    depthWrite:false, depthTest:false,
    uniforms:{horizon:{value:horizon},grain:{value:grain}},
    vertexShader:`
      varying vec3 ray;
      void main() {
        vec2 xy = position.xy / vec2(projectionMatrix[0][0],projectionMatrix[1][1]);
        ray = vec3(xy,-1.) * mat3(viewMatrix);
        gl_Position = vec4(position.xy,1.,1.);
      }
    `,
    fragmentShader:`
      varying vec3 ray;
      uniform sampler2D grain;
      uniform vec3 horizon;
      void main() {
        vec3 dir = normalize(ray);
        float h = max(0.,dir.y);
        vec3 sky = mix(horizon,vec3(.017,.057,.128),1.-exp(-4.2*h));
        vec2 uv = dir.xz / (max(.04,h)+.12) * vec2(.012,.018);
        float clouds = .52*texture2D(grain,uv).r + .28*texture2D(grain,uv*2.37).r
                     + .14*texture2D(grain,uv*5.3).r + .06*texture2D(grain,uv*12.).r;
        float sun = max(0.,dot(dir,normalize(vec3(1.,.42,1.))));
        sky += vec3(.38,.28,.18)*pow(sun,12.)*smoothstep(0.,.24,h);
        sky = mix(sky,vec3(.58,.69,.79),.29*smoothstep(.43,.83,clouds)*smoothstep(.02,.19,h));
        gl_FragColor = vec4(sky,1.);
        #include <colorspace_fragment>
      }
    `,
  })
}

function groundMaterial(horizon: THREE.Color) {
  return new THREE.ShaderMaterial({
    depthWrite:false,
    uniforms:{
      grain:{value:groundNoise()},
      horizon:{value:horizon},
      dark:{value:new THREE.Color(0x273644)},
      light:{value:new THREE.Color(0x41585b)},
      lineColor:{value:new THREE.Color(0x7397b5)},
      showGrid:{value:true},
      riverCount:{value:0},
      riverFrame:{value:new THREE.Vector4(0,0,1,0)},
      sections:{value:new Float32Array(MAX_RIVER_SECTIONS*3)},
      terrain:{value:null}, terrainBox:{value:new THREE.Vector4()},
      trail:{value:null}, trailBox:{value:new THREE.Vector4()},
      brush:{value:new THREE.Vector3()}, ink:{value:new THREE.Color()},
    },
    vertexShader:`
      varying vec2 offsetXZ;
      void main() {
        // 平面跟随相机，纹理和网格始终对齐工程原点。
        offsetXZ = position.xz;
        vec3 relative = vec3(position.x,-cameraPosition.y,position.z);
        gl_Position = projectionMatrix * vec4(mat3(viewMatrix)*relative,1.);
      }
    `,
    fragmentShader:`
      varying vec2 offsetXZ;
      uniform sampler2D grain;
      uniform vec3 dark, light, horizon, lineColor;
      uniform bool showGrid;
      uniform int riverCount;
      uniform vec4 riverFrame;
      uniform vec3 sections[${MAX_RIVER_SECTIONS}];
      uniform sampler2D terrain, trail;
      uniform vec4 terrainBox, trailBox;
      uniform vec3 brush, ink;

      vec3 river(vec2 st,vec3 land,float tone,float d) {
        float px = max(.06,fwidth(d));
        // 滨江绿带、步道和窄驳岸，远处按像素覆盖率淡化。
        vec3 grass = mix(vec3(.018,.063,.049),vec3(.06,.181,.108),tone);
        land = mix(land,grass,smoothstep(-16.-px,-8.+px,d));
        float walk = smoothstep(-6.-px,-6.+px,d)-smoothstep(-3.-px,-3.+px,d);
        land = mix(land,vec3(.18,.205,.19),walk*.85);
        float rim = smoothstep(-1.-px,-1.+px,d)-smoothstep(-px,px,d);
        land = mix(land,vec3(.35,.415,.39),rim);

        // 深槽偏蓝，浅岸透青。两档沿江纹理使用地面已有的 mipmap，远看仍能分清桥面。
        float broad = texture2D(grain,st/vec2(7900.,2100.)).r;
        float ripple = texture2D(grain,st/vec2(213.,1310.)+broad*.04).r;
        float wave = texture2D(grain,st/vec2(720.,2540.)+ripple*.003).r;
        vec3 water = mix(vec3(.016,.22,.245),vec3(.007,.071,.159),smoothstep(0.,67.,d+10.*(broad-.5)));
        water *= .70+.32*broad+.19*wave+.11*ripple;
        water += vec3(.10,.22,.24)*smoothstep(.68,.94,.65*ripple+.35*wave);
        return mix(land,water,smoothstep(-px,px,d));
      }

      float lines(vec2 cell) {
        vec2 pixel = max(fwidth(cell),vec2(.00001));
        vec2 d = abs(fract(cell+.5)-.5)/pixel;
        vec2 ink = (1.-smoothstep(.0,.95,d))*(1.-smoothstep(.055,.20,pixel));
        return max(ink.x,ink.y);
      }

      void main() {
        vec2 p = offsetXZ+cameraPosition.xz;
        mat2 rotate = mat2(.8,.6,-.6,.8);
        float tone = .42*texture2D(grain,p/16384.).r
                   + .28*texture2D(grain,rotate*p/3290.).r
                   + .18*texture2D(grain,p/530.).r
                   + .12*texture2D(grain,rotate*p/37.).r;
        vec3 base = mix(dark,light,tone);
        vec2 delta = p-riverFrame.xy;
        vec2 axis = riverFrame.zw;
        vec2 st = vec2(dot(delta,axis),dot(delta,vec2(-axis.y,axis.x)));
        vec3 soil = base;
        if (riverCount>0) {
          vec2 banks = sections[0].yz;
          for (int i=1;i<${MAX_RIVER_SECTIONS};i++) {
            if (i>=riverCount) break;
            vec3 a=sections[i-1], b=sections[i];
            banks = mix(a.yz,b.yz,smoothstep(a.x,b.x,st.x));
            if (st.x<=b.x) break;
          }
          base = river(st,base,tone,min(st.y-banks.x,banks.y-st.y));
        }
        if (terrainBox.z>0.) {
          vec2 uv = (p-terrainBox.xy)/terrainBox.zw;
          vec4 mask = texture2D(terrain,uv);
          base = mix(base,soil,mask.b);
          vec3 park = mix(vec3(.023,.081,.069),vec3(.068,.187,.127),tone);
          base = mix(base,park,.88*mask.g);
          float d = mix((mask.r-.5)*7.,mask.a*55.-2.15,smoothstep(.83,1.,mask.r));
          vec3 stream = river(st,base,tone,d);
          base = mix(base,stream,smoothstep(.01,.32,mask.r));
        }
        if (brush.z>0.) {
          float edge = length(p-brush.xy)-brush.z;
          float pixel = max(.06,fwidth(edge));
          float stroke = 0.;
          if (trailBox.z>0.) stroke = texture2D(trail,(p-trailBox.xy)/trailBox.zw).b;
          base = mix(base,ink,max(.35*stroke,.19*(1.-smoothstep(-pixel,pixel,edge))));
          base = mix(base,ink,1.-smoothstep(.6,1.6,abs(edge)/pixel));
        }
        float range = length(offsetXZ);
        float distanceRatio = range/max(250.,abs(cameraPosition.y));
        if (showGrid) {
          float ink = max(.115*lines(p/10.),.22*lines(p/50.));
          base = mix(base,lineColor,ink*(1.-smoothstep(1.6,4.,distanceRatio)));
        }
        float fade = max(smoothstep(2.,7.,distanceRatio),smoothstep(4000.,8500.,range));
        gl_FragColor = vec4(mix(base,horizon,fade),1.);
        #include <colorspace_fragment>
      }
    `,
  })
}

export function useGroundGrid(scene: Ref<THREE.Scene | null>) {
  let ground: THREE.Mesh<THREE.PlaneGeometry,THREE.ShaderMaterial> | null = null
  let sky: THREE.Mesh<THREE.PlaneGeometry,THREE.ShaderMaterial> | null = null
  let axis: THREE.AxesHelper | null = null

  function init(): void {
    if (!scene.value || ground) return
    const background = scene.value.background
    const horizon = background instanceof THREE.Color ? background : new THREE.Color(0x7994a9)
    const plane = new THREE.PlaneGeometry(18000,18000).rotateX(-Math.PI/2)
    ground = new THREE.Mesh(plane,groundMaterial(horizon))
    ground.name = 'ground'
    ground.frustumCulled = false
    // 编辑底板和辅助线先画，不遮挡负高程隧道，也不与地面道路争深度。
    ground.renderOrder = -3
    scene.value.add(ground)

    sky = new THREE.Mesh(new THREE.PlaneGeometry(2,2),skyMaterial(horizon,ground.material.uniforms.grain.value))
    sky.name = 'sky'
    sky.renderOrder = -4
    sky.frustumCulled = false
    scene.value.add(sky)

    axis = new THREE.AxesHelper(20)
    axis.renderOrder = -1
    for (const mat of [axis.material].flat()) mat.depthWrite = false
    axis.position.y = 0.1
    scene.value.add(axis)
  }

  function setVisible(visible: boolean): void {
    if (ground) ground.material.uniforms.showGrid.value = visible
  }

  function setMask(name:'terrain'|'trail', map:EnvironmentRaster) {
    if (!ground) return
    const uniforms = ground.material.uniforms
    uniforms[name].value?.dispose()
    uniforms[name].value = null
    const box = uniforms[name+'Box'].value
    if (!map) return void box.set(0,0,0,0)
    const {width,height,left,top,data} = map
    const texture = new THREE.DataTexture(data,width,height)
    texture.magFilter = texture.minFilter = THREE.LinearFilter
    texture.needsUpdate = true
    uniforms[name].value = texture
    box.set(left*cellSize,top*cellSize,width*cellSize,height*cellSize)
  }

  function cursor(mode:BrushMode, x=0,y=0,radius=0) {
    if (!ground) return
    const uniforms = ground.material.uniforms
    uniforms.brush.value.set(x,y,radius)
    uniforms.ink.value.set({BLOCK:0x87edaf,RIVER:0x52dfff,ERASE:0xff9369,RESTORE:0xf4e8bd}[mode])
  }

  function dispose(): void {
    if (sky) {
      sky.removeFromParent()
      sky.geometry.dispose()
      sky.material.dispose()
      sky = null
    }
    if (ground) {
      setMask('terrain',undefined)
      setMask('trail',undefined)
      ground.removeFromParent()
      ground.geometry.dispose()
      ground.material.uniforms.grain.value.dispose()
      ground.material.dispose()
      ground = null
    }
    if (axis) {
      axis.removeFromParent()
      axis.dispose()
      axis = null
    }
  }

  function setAxesVisible(visible: boolean) {
    if (axis) axis.visible = visible
  }
  function setRiver(river?:River) {
    if (!ground) return
    const {riverCount,riverFrame,sections} = ground.material.uniforms
    riverCount.value = river?.sections.length ?? 0
    if (!river) return void riverFrame.value.set(0,0,1,0)
    riverFrame.value.set(...river.origin,...riverAxis(river))
    river.sections.forEach((row,i)=>sections.value.set(row,i*3))
  }
  return { init, setVisible, setAxesVisible, setRiver, setMask, cursor, dispose }
}
