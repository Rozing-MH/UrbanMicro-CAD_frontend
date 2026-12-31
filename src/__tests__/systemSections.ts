import profiles from '../../../Backend/scripts/catalog/sections.json?raw'
import defaults from '../../../Backend/scripts/catalog/defaults.json?raw'
import { installSystemCatalog } from '@/services/systemCatalog'
import type { CrossSectionProfile } from '@/types/road-network'

const seed = JSON.parse(profiles) as {profile:CrossSectionProfile}[]
export const BUILT_IN_PROFILES = seed.map(row=>row.profile)
installSystemCatalog(BUILT_IN_PROFILES,JSON.parse(defaults))
