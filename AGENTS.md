# UrbanMicro-CAD Frontend

> 双仓工作区遵循[工作区说明](../AGENTS.md)，本文件补充前端规则。

## 业务数据

PostgreSQL 是业务数据的唯一权威来源。样例需要新横断面时，先在后端系统模板库登记，再按稳定 ID 引用。不得在样例内单建断面，也不得在前后端分别维护默认库。前端通过接口取数，工程快照保留保存时的内容。变更需要验证初始化、升级、引用完整性和历史兼容。

## 第二轮开发与文档维护

- 开始任务先看[总计划](docs/第二轮开发/02-后续开发总计划.md)、[验收矩阵](docs/第二轮开发/03-功能验收矩阵.md)和相关[已知问题](docs/第二轮开发/04-已知问题清单.md)。原开发计划用于追溯历史。
- 每批代码、测试、配置或文档变更同时更新[前端变更日志](docs/工作日志/前端变更日志.md)。按[维护规则](docs/第二轮开发/06-维护规则与变更记录.md)回写相关任务状态、问题、范围和设计。新增任务先补编号和验收条件。
- 交互在浏览器复测，拓扑修改验证规则继承、多步撤销重做与保存重开。跨端变更用同一编号同步两端日志与契约。日志写明实测、未测和下一步，禁止用构建通过代替功能验收。

## 技术栈

- Vue 3.4 + TypeScript 5.3 + Vite 5
- Pinia 状态管理
- Three.js 0.160 — 3D 路网渲染
- Comlink + Web Workers — 几何计算与仿真
- bezier-js — 曲线数学
- clipper-lib — 多边形裁剪
- d3-delaunay — Delaunay 三角剖分

## 目录职责

```
src/
├── api/           REST API 客户端（axios）
├── adapters/      第三方库适配层（Clipper2D, Delaunay, BezierJs）
├── commands/      用户操作命令（可撤销/重做）
├── composables/   Vue 组合式函数
├── services/      纯业务逻辑（不依赖 Vue）
├── stores/        Pinia 状态管理
├── types/         TypeScript 类型定义
├── utils/         工具函数（roadProfiles, roadGeometry）
├── workers/       Web Worker（geometry, simulation）
├── components/
│   ├── panels/    左侧资产、右侧属性、底部时间轴面板
│   ├── toolbar/   顶部工具栏
│   └── viewport/  Three.js 主视口
├── views/         页面视图（Dashboard, Editor, Login）
├── router/        Vue Router
└── styles/        CSS（tokens, base）
```

## 编码规则

### Command 模式
- 所有用户可撤销操作必须走 `HistoryStack.execute(command)`
- 命令在 `commands/` 目录下，文件名 `{动词}{名词}Command.ts`
- 新命令必须在 `commands/index.ts` 统一导出
- 详见全局规则 `rules/urbanmicro/command-pattern.md`

### Three.js
- Three 对象用 `shallowRef`，禁止 `ref`/`reactive` 包裹
- Geometry/Material/Texture 必须 `dispose`
- 预览资源在 `clearPreview()` 中统一释放
- 模块级复用共享 Geometry 实例
- 详见全局规则 `rules/urbanmicro/three-js.md`

### Store
- 状态变更只通过 Pinia action，禁止直接赋值
- 序列化格式对齐设计文档（topologyData + ruleData + odConfig）
- 旧数据兼容读取，新保存使用文档格式

### 视口交互
- 工具交互在 `ThreeViewport.vue` 中实现
- 工具切换时清理临时状态（锚点 mesh、预览 mesh、选中高亮）
- `onBeforeUnmount` 清理所有 Three 资源和事件监听

## 构建与验证

```bash
npm run type-check   # vue-tsc --noEmit
npm test             # Vitest
npm run build        # vue-tsc --noEmit && vite build
npm run dev          # vite 开发服务器
```

## 当前版本

基于变更日志最新版本号，每次变更 0.0.1 递增。
