/** Bundled app templates, updated with the operating system */
export const UMBREL_APP_STORE_REPO = 'titan://catalog'
export const OFFICIAL_APP_STORE_REPO = 'https://github.com/getumbrel/umbrel-apps.git'
// Titan's own apps, such as Murmur in German. Titan loads it like the official catalog, so its apps update
// without a system update. The catalog isn't signed, so an app in it only takes the place of the official or
// bundled app with the same ID when that ID is in TITAN_CATALOG_OVERRIDES, and every image in its compose file
// has to be pinned by digest (see titan-catalog-policy.ts).
export const TITAN_CATALOG_REPO = 'https://github.com/ra5on/Titan-Catalog.git'
// The official or bundled apps Titan's catalog may replace with its own version
export const TITAN_CATALOG_OVERRIDES: readonly string[] = ['murmur']
export const OFFICIAL_APP_STORE_GALLERY = 'https://getumbrel.github.io/umbrel-apps-gallery'

// Marker file indicating first start after a backup restore
export const BACKUP_RESTORE_FIRST_START_FLAG = '.is-backups-restore-first-start'
