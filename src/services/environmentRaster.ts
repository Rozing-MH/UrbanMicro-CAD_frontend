import { bounds, cellSize, type Environment, type Span } from './environment'

// RGBA 分别记录水面、街区、覆盖自动背景的范围、离岸深度。外圈留出滤波范围。
export function rasterize(spans:Span[], layer?:Environment) {
  if (!spans.length) return
  const box = bounds(spans)
  const margin = layer ? 4 : 1
  const width = box.width+margin*2, height = box.height+margin*2, left = box.left-margin, top = box.top-margin
  const data = new Uint8Array(width*height*4)
  const water = new Set(layer?.areas.filter(a=>a.kind==='RIVER').map(a=>a.id))
  for (const [row,l,r,id] of spans) {
    const river = water.has(id)
    for (let offset=((row-top)*width+l-left)*4, end=offset+(r-l)*4;offset<end;offset+=4) {
      data[offset] = river ? 255 : 0
      data[offset+1] = id && !river ? 255 : 0
      data[offset+2] = 255
      data[offset+3] = river ? 255 : 0
    }
  }
  // 两次扫描估计至干地的距离，水道弯折或交汇处没有分段接缝。
  if (water.size) {
    const stride = width*4
    for (const direction of [1,-1]) {
      const dx = direction*4, dy = direction*stride
      for (let i=direction>0 ? stride+7 : data.length-stride-5; i>stride && i<data.length-stride; i+=dx) {
        if (data[i]) data[i] = Math.min(data[i],data[i-dx]+20,data[i-dy]+20,
          data[i-dy-dx]+28,data[i-dy+dx]+28)
      }
    }
    // 用可分离的二项滤波平滑斜岸。只改水面显示，拾取与楼栋仍用原始边界。
    const tmp = new Uint8Array(width*height)
    for (const step of [1,width]) {
      for (let i=3*step;i<tmp.length-3*step;i++) {
        const p=i*4, d=step*4
        tmp[i] = (20*data[p] + 15*(data[p-d]+data[p+d]) + 6*(data[p-2*d]+data[p+2*d])
          + data[p-3*d]+data[p+3*d]+32) >> 6
      }
      for (let i=0;i<tmp.length;i++) data[4*i]=tmp[i]
    }
  }
  const pixel = (x:number,y:number) => {
    const i = Math.floor(x/cellSize)-left, j = Math.floor(y/cellSize)-top
    return i<0 || i>=width || j<0 || j>=height ? -4 : (j*width+i)*4
  }
  return {
    width,height,left,top,data,
    painted:(x:number,y:number)=>!!data[pixel(x,y)+2],
    block:(x:number,y:number)=>!!data[pixel(x,y)+1],
    nearWater(x:number,y:number) {
      if (!water.size) return false
      // 包括楼角、阴影及一小段岸边退距。
      for (let dx=-12;dx<=12;dx+=cellSize) for (let dy=-12;dy<=12;dy+=cellSize) {
        if (data[pixel(x+dx,y+dy)+3]) return true
      }
      return false
    },
  }
}
export type EnvironmentRaster = ReturnType<typeof rasterize>
