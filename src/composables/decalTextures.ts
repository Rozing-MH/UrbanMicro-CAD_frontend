/**
 * @file Canvas 纹理生成纯函数 — 供 DecalRenderer 使用
 * 所有函数无副作用，生成 THREE.CanvasTexture 实例。
 */
import * as THREE from 'three'
import type { TurnDirection } from '@/types/road-network'
import type { LaneMarkingType } from '@/types/traffic-rule'

// ─── 颜色映射 ───────────────────────────────────────────────

const COLOR_WHITE = '#ffffff'
const COLOR_YELLOW = '#ffcc00'

/** LaneMarkingType → CSS 颜色 */
function markingColor(type: LaneMarkingType): string {
  return type.includes('YELLOW') ? COLOR_YELLOW : COLOR_WHITE
}

// ─── 箭头纹理 ───────────────────────────────────────────────

/**
 * 创建车道转向箭头纹理。
 * 128×128 Canvas，透明背景，白色 Path2D 矢量箭头。
 * 多方向共用箭杆，直行向前，左右转及掉头从杆上分支。
 */
export function createArrowTexture(directions: TurnDirection[]): THREE.CanvasTexture {
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!

  ctx.clearRect(0, 0, size, size)

  const turns = new Set(directions)
  if (turns.size) drawCombinedArrow(ctx,turns)

  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

function drawCombinedArrow(ctx: CanvasRenderingContext2D, turns: Set<TurnDirection>) {
  const straight = turns.has('STRAIGHT'), back = turns.has('U_TURN')
  const left = turns.has('LEFT'), right = turns.has('RIGHT')
  const offset = straight ? 14 : 24
  const x = (left || back)===right ? 64 : right ? 64-offset : 64+offset
  const branch = straight ? 64 : 34
  const hook = left ? 84 : straight ? 62 : 38
  const top = straight ? 30 : back && !left ? hook : branch+19
  ctx.fillStyle = ctx.strokeStyle = COLOR_WHITE
  ctx.lineWidth = 14
  ctx.fillRect(x-7,top,14,116-top)
  function head(ax:number,ay:number,bx:number,by:number,cx:number,cy:number) {
    ctx.beginPath()
    ctx.moveTo(ax,ay)
    ctx.lineTo(bx,by)
    ctx.lineTo(cx,cy)
    ctx.closePath()
    ctx.fill()
  }
  if (straight) head(x,5,x-22,35,x+22,35)
  for (const sign of [-1,1]) {
    if (sign<0 ? !left : !right) continue
    const y = back && left && straight ? 44 : branch
    ctx.beginPath()
    ctx.moveTo(x,y+19)
    ctx.quadraticCurveTo(x,y,x+sign*20,y)
    ctx.lineTo(x+sign*32,y)
    ctx.stroke()
    head(x+sign*56,y,x+sign*30,y-17,x+sign*30,y+17)
  }
  if (back) {
    ctx.beginPath()
    ctx.ellipse(x-19,hook,19,15,0,0,-Math.PI,true)
    ctx.lineTo(x-38,hook+7)
    ctx.stroke()
    head(x-38,hook+24,x-54,hook+5,x-22,hook+5)
  }
}

// ─── 斑马线纹理 ─────────────────────────────────────────────

/**
 * 创建人行横道（斑马线）纹理。
 * 128×64 Canvas，透明背景，6 条白色横纹。
 */
export function createCrosswalkTexture(): THREE.CanvasTexture {
  const w = 128
  const h = 64
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!

  ctx.clearRect(0, 0, w, h)

  const stripeCount = 6
  const stripeWidth = w / (stripeCount * 2 - 1)
  ctx.fillStyle = COLOR_WHITE

  for (let i = 0; i < stripeCount; i++) {
    const x = i * stripeWidth * 2
    ctx.fillRect(x, 0, stripeWidth, h)
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

// ─── 车道标线纹理 ───────────────────────────────────────────

/**
 * 创建实线标线纹理。
 * 128×16 Canvas，居中实线。
 */
export function createSolidMarkingTexture(color: string): THREE.CanvasTexture {
  const w = 128
  const h = 16
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!

  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = color
  ctx.fillRect(0, h * 0.3, w, h * 0.4)

  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

/**
 * 创建虚线标线纹理。
 * 128×16 Canvas，居中虚线。
 */
export function createDashedMarkingTexture(
  color: string,
  dashRatio: number = 0.5,
): THREE.CanvasTexture {
  const w = 128
  const h = 16
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!

  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = color

  const dashLen = w * dashRatio / 4
  const gapLen = w * (1 - dashRatio) / 4
  let x = 0
  for (let i = 0; i < 4; i++) {
    ctx.fillRect(x, h * 0.3, dashLen, h * 0.4)
    x += dashLen + gapLen
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

/**
 * 创建双实线标线纹理。
 * 128×16 Canvas，两条平行实线。
 */
export function createDoubleMarkingTexture(color: string): THREE.CanvasTexture {
  const w = 128
  const h = 16
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!

  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = color
  ctx.fillRect(0, h * 0.15, w, h * 0.25)
  ctx.fillRect(0, h * 0.6, w, h * 0.25)

  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

// ─── 纹理缓存键 & 工厂 ──────────────────────────────────────

/** 根据标线类型获取缓存的纹理 */
export function getMarkingTexture(
  cache: Map<string, THREE.CanvasTexture>,
  type: LaneMarkingType,
): THREE.CanvasTexture {
  const cached = cache.get(type)
  if (cached) return cached

  const color = markingColor(type)
  let texture: THREE.CanvasTexture

  if (type.startsWith('DASHED')) {
    texture = createDashedMarkingTexture(color)
  } else if (type.startsWith('DOUBLE') || type.startsWith('SOLID_DOUBLE')) {
    texture = createDoubleMarkingTexture(color)
  } else {
    texture = createSolidMarkingTexture(color)
  }

  cache.set(type, texture)
  return texture
}

/** 根据箭头方向组合获取缓存的纹理 */
export function getArrowTexture(
  cache: Map<string, THREE.CanvasTexture>,
  directions: TurnDirection[],
): THREE.CanvasTexture {
  const key = `arrow:${[...directions].sort().join('+')}`
  const cached = cache.get(key)
  if (cached) return cached

  const texture = createArrowTexture(directions)
  cache.set(key, texture)
  return texture
}

/** 获取缓存的斑马线纹理 */
export function getCrosswalkTexture(
  cache: Map<string, THREE.CanvasTexture>,
): THREE.CanvasTexture {
  const key = 'crosswalk'
  const cached = cache.get(key)
  if (cached) return cached

  const texture = createCrosswalkTexture()
  cache.set(key, texture)
  return texture
}
