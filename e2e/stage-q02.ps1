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
    'src/test','scripts','Dockerfile','.dockerignore','docker-compose.yml','docker-compose.fresh.yml','application-local.yml.example')
Export-Q02Source Frontend HEAD $stage ($web + @('e2e','vitest.config.ts','docs/第二轮开发/M1-A'))
Export-Q02Source Backend HEAD $stage $api

# P04-B still reads its own design document to generate the 36-row baseline.
$previous = (New-Item -ItemType Directory -Path "$stage/previous").FullName
Export-Q02Source Frontend c62cb69ccfa92ac78a1ff09a7b4354711b420d57 $previous $web
Export-Q02Source Backend 4ea3124fd5193d886dc2b2a81877b755ddb58416 $previous ($api + @('docs/开发设计文档/数据库设计文档.md'))
