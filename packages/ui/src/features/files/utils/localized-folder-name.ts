import type {TFunction} from 'i18next'

// The folders Titan makes in every account's home, by what they are for.
// user.get says which folder plays which role for the signed-in account: a
// German account's are Dokumente and Fotos on disk, an account from before
// Titan 0.5 that was never moved over keeps the English names, and so does
// a server that doesn't say. On screen every one reads in the UI's language.
// Keep in sync with umbreld's modules/files/home-folder-names.ts.
export const HOME_FOLDER_ROLES = ['downloads', 'documents', 'photos', 'videos'] as const

export type HomeFolderRole = (typeof HOME_FOLDER_ROLES)[number]
export type HomeFolders = Record<HomeFolderRole, string>

export const LEGACY_HOME_FOLDERS: Readonly<HomeFolders> = Object.freeze({
	downloads: 'Downloads',
	documents: 'Documents',
	photos: 'Photos',
	videos: 'Videos',
})

const HOME_FOLDER_KEYS = {
	documents: 'files-home-folder.documents',
	downloads: 'files-home-folder.downloads',
	photos: 'files-home-folder.photos',
	videos: 'files-home-folder.videos',
} as const satisfies Record<HomeFolderRole, string>

// Every name Titan gives a role in any language, for telling home folders apart
// where only the path is known, like another account's home
const HOME_FOLDER_NAMES_BY_ROLE: Record<HomeFolderRole, readonly string[]> = {
	downloads: ['Downloads'],
	documents: ['Documents', 'Dokumente'],
	photos: ['Photos', 'Fotos'],
	videos: ['Videos'],
}

// The role of the home folder at `path` in the account whose home is
// `homePath`, or undefined when it isn't one. Only the account's own home
// counts: "Documents" anywhere deeper is the user's own folder.
export function homeFolderRole(
	path: string,
	homePath: string,
	homeFolders: HomeFolders = LEGACY_HOME_FOLDERS,
): HomeFolderRole | undefined {
	if (!path.startsWith(`${homePath}/`)) return undefined
	const name = path.slice(homePath.length + 1)
	return HOME_FOLDER_ROLES.find((role) => homeFolders[role] === name)
}

// The role of a folder directly in `homeRoot` named as Titan names a home
// folder in any language (Photos, Fotos), for any account's home
export function homeFolderRoleByName(path: string, homeRoot: string): HomeFolderRole | undefined {
	if (!path.startsWith(`${homeRoot}/`)) return undefined
	const name = path.slice(homeRoot.length + 1)
	return HOME_FOLDER_ROLES.find((role) => HOME_FOLDER_NAMES_BY_ROLE[role].includes(name))
}

// The translation key for a path that is one of the home folders, else
// undefined. A role in `untranslated` (user.get's untranslatedHomeFolders: a
// folder that kept its English name beside the user's own German one) reads
// as it is named on disk, so it has none.
export function homeFolderNameKey(
	path: string,
	homePath: string,
	homeFolders?: HomeFolders,
	untranslated: readonly HomeFolderRole[] = [],
) {
	const role = homeFolderRole(path, homePath, homeFolders)
	return role && !untranslated.includes(role) ? HOME_FOLDER_KEYS[role] : undefined
}

// The account's home folders as paths, in the order of the default favorites
export function homeFolderPaths(homePath: string, homeFolders: HomeFolders = LEGACY_HOME_FOLDERS) {
	return HOME_FOLDER_ROLES.map((role) => `${homePath}/${homeFolders[role]}`)
}

// The name to show for the folder at `path`: a home folder's in the UI's
// language, anything else as `fallback` has it (by default the path's last
// segment). It goes by the path alone, so a name the server already
// translated is never translated twice.
export function localizedFolderName(
	path: string,
	{
		homePath,
		homeFolders,
		untranslated,
		t,
		fallback,
	}: {
		homePath: string
		homeFolders?: HomeFolders
		untranslated?: readonly HomeFolderRole[]
		t: TFunction
		fallback?: string
	},
): string {
	const key = homeFolderNameKey(path, homePath, homeFolders, untranslated)
	if (key) return t(key)
	return fallback ?? (path.split('/').filter(Boolean).pop() || path)
}

// A path in a snapshot of the owner's home as it is now: a snapshot from
// before the home folders were renamed (Home/Documents) restores into the
// folder that plays that role now (Home/Dokumente). `relative` is the path
// below Home, without a leading slash.
export function currentHomeRelativePath(relative: string, homeFolders: HomeFolders = LEGACY_HOME_FOLDERS) {
	const [first, ...rest] = relative.split('/')
	const role = HOME_FOLDER_ROLES.find((role) => LEGACY_HOME_FOLDERS[role] === first)
	if (!role || homeFolders[role] === first) return relative
	return [homeFolders[role], ...rest].join('/')
}
