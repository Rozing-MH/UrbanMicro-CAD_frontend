import design from '../../docs/开发设计文档/数据库设计文档.md?raw'
import type { CrossSectionProfile } from '@/types/road-network'

// 与初始化脚本共用同一批种子，生产包不引入设计文档。
const seed = JSON.parse(design.split('$sections$')[1]) as { profile: CrossSectionProfile }[]
export const BUILT_IN_PROFILES = seed.map(row=>row.profile)
