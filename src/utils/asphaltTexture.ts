import * as THREE from 'three'

/** 沥青贴图单块对应的世界尺寸（米），渲染层按此平铺 UV */
export const ASPHALT_TILE_METERS = 4
const TEXTURE_SIZE = 256

/** 固定种子的伪随机数，保证每次生成的纹理一致（避免闪烁） */
function createRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

function drawBase(ctx: CanvasRenderingContext2D): void {
  ctx.fillStyle = '#4a4a4a'
  ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE)
}

/** 深浅不一的颗粒，模拟沥青骨料 */
function drawSpeckles(ctx: CanvasRenderingContext2D, random: () => number): void {
  for (let i = 0; i < 2600; i++) {
    const x = random() * TEXTURE_SIZE
    const y = random() * TEXTURE_SIZE
    const radius = 0.4 + random() * 1.4
    const shade = 55 + Math.floor(random() * 70)
    ctx.fillStyle = `rgba(${shade}, ${shade}, ${shade}, ${0.35 + random() * 0.45})`
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
}

/** 少量深色斑块，打破均匀感 */
function drawPatches(ctx: CanvasRenderingContext2D, random: () => number): void {
  for (let i = 0; i < 14; i++) {
    const x = random() * TEXTURE_SIZE
    const y = random() * TEXTURE_SIZE
    const radius = 8 + random() * 22
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
    gradient.addColorStop(0, 'rgba(28, 28, 28, 0.28)')
    gradient.addColorStop(1, 'rgba(28, 28, 28, 0)')
    ctx.fillStyle = gradient
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
}

/**
 * 生成程序化沥青纹理。
 * 不依赖外部图片资源，避免贴图 404 导致路面回退成纯色。
 */
export function createAsphaltTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = TEXTURE_SIZE
  canvas.height = TEXTURE_SIZE
  const ctx = canvas.getContext('2d')
  const texture = new THREE.CanvasTexture(canvas)
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.colorSpace = THREE.SRGBColorSpace
  // 无 2D 上下文时保留纯色兜底，不抛异常
  if (!ctx) return texture

  const random = createRandom(20261217)
  drawBase(ctx)
  drawSpeckles(ctx, random)
  drawPatches(ctx, random)
  texture.needsUpdate = true
  return texture
}