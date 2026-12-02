import type {TFunction} from 'i18next'

// The folders Titan makes in every account's home. On disk (and in every API
// path) they keep these English names; on screen they read in the account's
// language. Keep in sync with umbreld's modules/files/home-folder-names.ts.
const HOME_FOLDER_KEYS = {
	Documents: 'files-home-folder.documents',
	Downloads: 'files-home-folder.downloads',
	Photos: 'files-home-folder.photos',
	Videos: 'files-home-folder.videos',
} as const

// The translation key for a path that is one of the home folders, else undefined.
// Only the account's own home counts: "Documents" anywhere deeper is the user's own folder.
export function homeFolderNameKey(path: string, homePath: string) {
	if (!path.startsWith(`${homePath}/`)) return undefined
	const name = path.slice(homePath.length + 1)
	return Object.hasOwn(HOME_FOLDER_KEYS, name) ? HOME_FOLDER_KEYS[name as keyof typeof HOME_FOLDER_KEYS] : undefined
}

// The name to show for the folder at `path`: a home folder's in the UI's
// language, anything else as `fallback` has it (by default the path's last
// segment). It goes by the path alone, so a name the server already
// translated is never translated twice.
export function localizedFolderName(
	path: string,
	{homePath, t, fallback}: {homePath: string; t: TFunction; fallback?: string},
): string {
	const key = homeFolderNameKey(path, homePath)
	if (key) return t(key)
	return fallback ?? (path.split('/').filter(Boolean).pop() || path)
}
