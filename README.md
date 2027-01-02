# UrbanMicro-CAD 前端

## U84 · 一键启动与 IDEA

双击工作区根目录的 **启动云端.cmd**。在 IDEA 运行后端时，前端可直接执行 `npm.cmd run dev`，也可双击启动按钮复用已就绪的后端。详见[云端启动说明](../Backend/docs/U84云端启动.md)。保存直接写入云端。

## U83 · 云端手测入口

5177 手测页面经同源 API 访问[云端数据库](../Backend/docs/U83云端手测连接.md)，保存会写入云端。旧 5176 本机副本已停。

## U82 · 云端五表已迁入

[云端数据核对](../Backend/docs/U82五表迁入云端.md)确认迁入时 67 行与已测基线相符。

## U81-B · 迁移回退

配套后端已修复旧库模板列表 500。早期 public 缺少系统断面和预设，只供隔离回读。编辑器使用完整的 urbanmicro 目录。切换后有新增写入时，按[回退检查](../Backend/docs/U81回退与迁移前检查.md)从最新恢复点核对，见[浏览器复跑](e2e/README.md)。

## U77-C · 道路编辑

手绘、样例和重开工程共用 [roadEditing 预设](docs/开发设计文档/系统详细设计说明书.md)。已有短段可延长，旧桥可逐步减坡。手动输入的高程不按快捷键步进截断，跨层净空提示供核对，金额为估算。信控工具中删除只移除灯，环境工具中删除只影响当前笔迹或区域。详见[回归步骤](e2e/README.md)与[升级说明](../Backend/docs/Supabase迁移.md)。

## U77-C · 样例选项与默认断面

手绘默认值由系统预设 defaultProfileId 指定。未声明该字段的旧库仍用默认双车道。主线选项来自可切换的样例，固定样例保留自身配置。缺项时检查目录，修好后可用「刷新目录」保留当前工程重试。参见[接口和兼容说明](docs/开发设计文档/系统详细设计说明书.md)、[升级说明](../Backend/docs/Supabase迁移.md)及[回归步骤](e2e/README.md)。

## U77-C · 个人断面与高架设施

把匝道、桥下进口或高架主线另存为个人断面后，改名仍保留相应标线或设施。增删车道或改变方向会清除原进口分界序号。旧档仅在可识别时补缺。旧客户端打开个人副本时可能看不到新增效果。见[契约](docs/开发设计文档/系统详细设计说明书.md)、[目录升级](../Backend/docs/Supabase迁移.md)与[回归步骤](e2e/README.md)。

## U77-C · 两桥河道与取景

八一的赣江和两桥的全图定位参数随工程保存。删改道路不再开关江面，可在「环境」中单独关闭「样例赣江」。旧工程未记录岸线时，识别到原桥段后采用当前系统值。建议先核对水面再另存，旧客户端再次保存会丢失新字段。部署前参照[后端升级说明](../Backend/docs/Supabase迁移.md)备份和演练。见[复测](e2e/README.md)及[契约](docs/开发设计文档/系统详细设计说明书.md)。

## U77-B · 登录变化时保留工程

注册只需用户名和密码。编辑时登录失效或其他标签页切换账号，工程会锁定。**请保留原标签页，刷新或关闭会丢失未保存的内容。** 按提示重新登录原账号。如果已登录其他账号，在另一个标签页切回原账号，再点「验证当前登录」。恢复后核对修改并手动保存。遇到 409 时可另存或导出。旧档出现箭头冲突时先核对提示的节点和车道。

配套部署同批后端，无需迁表。升级或回退前先导出草稿，旧版会直接跳转登录且缺少删除后报表和箭头冲突检查。见[会话回归](e2e/README.md)和[契约](docs/开发设计文档/系统详细设计说明书.md)。

## U74 · 手绘街区与河道

在工具栏进入「环境」，选街区或河道，输入名称并拖动画笔。Alt 单击可选中已有手绘区。擦除会留空，还原会恢复自动背景。详见[使用与复测](e2e/README.md)。配套后端校验 [topologyData.environment](docs/开发设计文档/系统详细设计说明书.md)。无需迁表，旧版工程直接打开。回退前导出备份，旧版客户端保存会丢失新字段。

## P04-B · 本机注册与登录

开发服务器通过相对路径 `/api` 代理至本机后端。Vite 转发到回环地址时保留页面的 Host 和 Origin，手测换端口后仍可注册和登录。不需要调整生产 CORS 配置。详见[注册回归](e2e/README.md)。

## P04-C/D/E · 系统模板与工程归档

U71 更新赣州新世纪大桥立交。按后端说明升级样例库后，先保存当前工程，刷新并从项目资源重新加载赣州样例。新版含八条转向匝道及桥下两个信号路口。原工程与历史保留已有路网。见[验收说明](e2e/README.md)。

先按[后端说明](../Backend/README.md)初始化或升级 PostgreSQL，再配套部署两端。完整默认库含 49 种横断面、12 个样例的 22 个变体和一份编辑器预设。新断面先登记再引用。打开编辑器需读取系统配置，缺项时检查迁移与接口后重试。更新模板后刷新并重新加载样例，已保存的工程和历史保留原断面。

保存工程时写入交规、车流和仿真参数。仿真后选择「导出 PDF 并归档」，可从原工程的归档重新下载该时段轨迹与指标。普通 CSV 下载仅导出文件。U77-D 要求归档时工程版本、仿真参数及车道引用一致，缺运行预设的旧工程请先保存再运行。按信控车次加权，路段速度估算不计入评级。旧报告按原始数据读取，无须迁表。见[归档契约](docs/开发设计文档/系统详细设计说明书.md)。详见[数据与迁移清单](../Backend/docs/Supabase迁移.md)。测试需同时检出相邻的 Backend 仓库以读取部署样本，生产前端只通过 API 读取。

## U36–U38 · 画路高程与路口标线

按 D 在落笔前输入起点高程，点击起点后可分别输入两端高程。吸附已有道路或连续绘制时起点跟随原路。点「独立调整起点」后改成不同高度，新段从另一层起步。

按 R 选「路口」→「转向曲线」。在路口附近点击同向车道之间的白线，蓝点会吸附到分界线端头。移到另一条路的白线上看弧度，再点一下完成。无分界线时选「手调曲线」，依次点起点、终点和控制点。也可选「直线」、白虚线、白实线和擦除。

用「直行线开关」点目标路口，或在节点属性里勾选「显示直行辅助线」。只改变铺面显示。见[手测步骤](e2e/README.md)。旧工程默认显示直行线，回退前导出副本，旧客户端可能忽略[节点标线字段或第二控制点](docs/开发设计文档/系统详细设计说明书.md)。

## U29 · 两点画标线

按 R 选「两点」和「白实线」。在同一条同向车道分界线上点起点，移动看米数，再点终点。要改进口实线长度，让其中一点吸附到停止线，另一点放在希望开始排队的位置。再次贴停止线画即可改长或改短。Esc 取消当前一笔，再按退出。

白虚线、擦除和恢复默认也可以局部使用。选「整段」或在车道属性中改线型会替换该分界线的所有分段。旧工程可直接打开，回退客户端前请导出副本，旧版忽略 [markingRanges](docs/开发设计文档/系统详细设计说明书.md)。

## U05–U07 · 匝道、信号与右行

在新工程中载入苜蓿叶、菱形或涡轮模板查看渐变段。既有工程保留拓扑与规则。双向断面在视口和仿真中按右行排列，车道 ID 保持不变。

选择信控节点，在步阶的“放行方向”选择“直行和右转”或“左转和掉头”。共用进口可在两个步阶中各选一次。连接器决定车辆去向，禁转规则仍生效。旧步阶缺少 `movement` 时按“全部方向”处理。回退旧客户端前先保留工程副本，旧版会忽略方向限制。详见[设计与复测](docs/第二轮开发/05-路网编辑器专项设计.md)。

## Q02 · 从干净源码构建

前后端并列检出。仓库历史跟踪了 dist 和 node_modules，直接复制整个目录会带入旧包。使用 Node.js 22、npm 10、JDK 21、Maven 3.9 和 PowerShell 7.4+。浏览器验证另需本机 Chrome、PostgreSQL 命令行、PostGIS 和 uuid-ossp。

在双仓父目录用没有运行时凭据、VITE_* 覆盖或私有配置的会话执行。使用一个尚不存在的输出目录。[隔离导出](e2e/stage-q02.ps1)只读取两仓已提交的 HEAD 与指定回退版本，需要两仓本地历史。每组 revisions.txt 记录实际提交。未提交的修改不会进入副本。

当前后端从 [scripts](../Backend/scripts) 独立生成 SQL，两版均保留 Dockerfile、.dockerignore、两份 Compose 文件与公开配置示例。仅 P04-B 回退包需要随包的旧版数据库设计文档。执行[双版本演练](e2e/README.md)时使用各版本自己的生成器和输入。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
./Frontend/e2e/stage-q02.ps1 .local/verify/q02-run
Set-Location .local/verify/q02-run
foreach ($root in '.', 'previous') {
    Push-Location "$root/Frontend"
    try {
        npm.cmd ci
        if ($root -eq '.') {
            npm.cmd ci --prefix e2e
            npm.cmd run type-check
            npm.cmd test -- --no-cache
        }
        npm.cmd run build
    } finally { Pop-Location }
    Push-Location "$root/Backend"
    try {
        mvn.cmd "-Dspring.profiles.active=test" package
        ./scripts/k01.ps1
    } finally { Pop-Location }
}
```

仅构建当前前端时，在独立工作副本中执行 `npm ci`、`npm run build`。开发用 `npm run dev`。本工作区用 5177，/api 代理到回环 58439。没有云端配置的独立检出保留 5173 和 8080。生产只交付本次生成的 dist 内容。保留同一批核验过的 jar、版本记录及文件校验值，避免混用历史产物。见[后端建库与回退](../Backend/README.md)及[双版本演练](e2e/README.md)。K01 外部证据未齐前不发版。

## 部署与验证

客户端部署到站点根路径，API 固定为同源 /api。先验证数据库与后端，再切换静态目录。由 HTTPS 入口终止 TLS。以下示例放在 Nginx 的 server 内，按实际目录、后端地址及同源站点调整。静态资源与 Worker 必须返回正确 MIME 类型，代理需保留 /api 前缀和真实错误码。应用请求体上限为 2,100,000 字节。

```nginx
root /srv/urbanmicro/current;
include mime.types;
client_max_body_size 3m;
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy require-corp always;
location /api/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
location ~ ^/(actuator|api-docs|swagger-ui) { return 404; }
location /assets/ { try_files $uri =404; }
location /models/ { try_files $uri =404; }
location / { try_files $uri $uri/ /index.html; }
```

保留旧哈希资源供已打开页面加载，入口 HTML 避免长期缓存。确认登录、列表、新建、加载十字、保存、刷新 /editor/{id}、读历史和退出。检查跨源隔离、Worker 和模型请求。若切换失败，停写并先回切静态目录，再按后端说明回切兼容的 jar。确定历史和模板归属无误后恢复写入。

Q02 在 Windows 以 Vite preview 做[双版本回退](e2e/q02.mjs)，另以 [Nginx 和临时证书](e2e/q02-proxy.mjs)验证同源 HTTPS、双实例和共享 Redis。复跑见[步骤](e2e/README.md)。将 CORS_ALLOWED_ORIGINS 设为浏览器实际访问的来源。Linux 容器、Redis 7、目标证书链和内网访问需在隔离目标环境复验。
