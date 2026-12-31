import * as THREE from 'three'
import { type Ref } from 'vue'
import { riverSections } from '@/services/bayiRiver'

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

// 与建筑避让使用相同的分段三次插值。岸线直接画在地面下层，网格仍可覆盖水面。
const bankOffsets=()=>riverSections.map(([s,near,far],i)=>{
  if (!i) return `vec2 banks = vec2(${near},${far});`
  const [prev,a,b]=riverSections[i-1]
  return `banks += vec2(${near-a},${far-b}) * smoothstep(${prev.toFixed(2)},${s.toFixed(2)},st.x);`
}).join('\n')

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
      showRiver:{value:false},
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
      uniform bool showRiver;

      vec3 river(vec2 p,vec3 land,float tone) {
        vec2 st = vec2(2.*p.y-p.x,-2.*p.x-p.y-300.) / sqrt(5.);
        ${bankOffsets()}
        float d = min(st.y-banks.x,banks.y-st.y);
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
        if (showRiver) base = river(p,base,tone);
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

  function dispose(): void {
    if (sky) {
      sky.removeFromParent()
      sky.geometry.dispose()
      sky.material.dispose()
      sky = null
    }
    if (ground) {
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
  function setRiver(visible:boolean) {
    if (ground) ground.material.uniforms.showRiver.value=visible
  }
  return { init, setVisible, setAxesVisible, setRiver, dispose }
}
