import * as THREE from 'three'
import { type Ref } from 'vue'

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
  return { init, setVisible, setAxesVisible, dispose }
}
