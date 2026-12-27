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
        float fade = max(smoothstep(1.,5.,distanceRatio),smoothstep(4000.,8500.,range));
        gl_FragColor = vec4(mix(base,horizon,fade),1.);
        #include <colorspace_fragment>
      }
    `,
  })
}

export function useGroundGrid(scene: Ref<THREE.Scene | null>) {
  let ground: THREE.Mesh<THREE.PlaneGeometry,THREE.ShaderMaterial> | null = null
  let axis: THREE.AxesHelper | null = null

  function init(): void {
    if (!scene.value || ground) return
    const background = scene.value.background
    const horizon = background instanceof THREE.Color ? background : new THREE.Color(0x1a202b)
    const plane = new THREE.PlaneGeometry(18000,18000).rotateX(-Math.PI/2)
    ground = new THREE.Mesh(plane,groundMaterial(horizon))
    ground.name = 'ground'
    ground.frustumCulled = false
    // 编辑底板和辅助线先画，不遮挡负高程隧道，也不与地面道路争深度。
    ground.renderOrder = -3
    scene.value.add(ground)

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
