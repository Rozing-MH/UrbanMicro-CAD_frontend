#requires -Version 7.4
param([Parameter(Mandatory)][string]$Destination)

# Export committed inputs, never the workspace's tracked dist or node_modules.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$workspace = (Resolve-Path "$PSScriptRoot/../..").Path
$stage = (New-Item -ItemType Directory -Path $Destination).FullName

function Export-Q02Source([string]$Repo, [string]$Ref, [string]$Folder, [string[]]$Paths) {
    $source = Join-Path $workspace $Repo
    $revision = git -C $source rev-parse --verify "$Ref^{commit}"
    $zip = Join-Path $Folder "$Repo.zip"
    git -C $source archive --format=zip -o $zip $revision -- @Paths
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, (Join-Path $Folder $Repo), [Text.Encoding]::UTF8)
    "$Repo $revision" | Tee-Object -FilePath "$Folder/revisions.txt" -Append
}

$web = @('package.json','package-lock.json','index.html','src','public','tsconfig.json','tsconfig.node.json','vite.config.ts')
$api = @('pom.xml','src/main/java','src/main/resources/application.yml','src/main/resources/application-prod.yml',
    'src/test','scripts','docker-compose.yml','application-local.yml.example')
Export-Q02Source Frontend HEAD $stage ($web + @('e2e','vitest.config.ts','docs/第二轮开发/M1-A'))
Export-Q02Source Backend HEAD $stage ($api + @('docs/开发设计文档/数据库设计文档.md','docker-compose.fresh.yml'))

# Pre-E03 pair with external configuration. Require both repositories' local history.
$previous = (New-Item -ItemType Directory -Path "$stage/previous").FullName
Export-Q02Source Frontend a5e990080c669946142b76556675d1538ef9fdc3 $previous $web
Export-Q02Source Backend 4f988f1aa7da26974394caa9b946e3e3d3371cc2 $previous $api
