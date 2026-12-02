/** Bundled app templates, updated with the operating system */
export const UMBREL_APP_STORE_REPO = 'titan://catalog'
export const OFFICIAL_APP_STORE_REPO = 'https://github.com/getumbrel/umbrel-apps.git'
// Titan's own apps, such as Murmur in German. Titan loads it like the official catalog, so its apps update
// without a system update, and an app in it takes the place of the official one with the same ID.
export const TITAN_CATALOG_REPO = 'https://github.com/ra5on/Titan-Catalog.git'
export const OFFICIAL_APP_STORE_GALLERY = 'https://getumbrel.github.io/umbrel-apps-gallery'

// Marker file indicating first start after a backup restore
export const BACKUP_RESTORE_FIRST_START_FLAG = '.is-backups-restore-first-start'
