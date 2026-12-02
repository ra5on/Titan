import {OWNER_USER_ID} from '../user/constants.ts'

// The folders Titan makes in every account's home, by what they are for. Each
// account stores which folder on disk plays which role (`homeFolders`), named
// in the account's language when the account was made: a German account has
// Dokumente and Fotos. Accounts from before 0.5 that were never moved over
// keep the English names. Everything that means "the account's Photos folder"
// asks for the role, never for a fixed name.
// Keep in sync with packages/ui/src/features/files/utils/localized-folder-name.ts.
// The order is the order of the default favorites.
export const HOME_FOLDER_ROLES = ['downloads', 'documents', 'photos', 'videos'] as const

export type HomeFolderRole = (typeof HOME_FOLDER_ROLES)[number]
export type HomeFolders = Record<HomeFolderRole, string>

// The names every home folder had before 0.5, and still has in English
export const legacyHomeFolderNames: Readonly<HomeFolders> = Object.freeze({
	downloads: 'Downloads',
	documents: 'Documents',
	photos: 'Photos',
	videos: 'Videos',
})

// Languages with their own names. Any other language gets the English ones.
const HOME_FOLDER_NAMES_BY_LANGUAGE: Record<string, Readonly<HomeFolders>> = {
	en: legacyHomeFolderNames,
	de: Object.freeze({downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}),
}

// "de-DE", "de_AT" and "DE" all count as German
function baseLanguage(language: string | undefined) {
	return language?.toLowerCase().split(/[-_]/)[0] ?? ''
}

// The names a new account gets for its home folders in `language`
export function defaultHomeFolderNames(language?: string): HomeFolders {
	return {...(HOME_FOLDER_NAMES_BY_LANGUAGE[baseLanguage(language)] ?? legacyHomeFolderNames)}
}

// A folder name directly in the home, as a stored role map may hold it
function isHomeFolderName(name: unknown): name is string {
	return (
		typeof name === 'string' &&
		name.length > 0 &&
		name.length <= 255 &&
		name !== '.' &&
		name !== '..' &&
		!name.includes('/') &&
		!name.includes('\0')
	)
}

export function isHomeFolders(value: unknown): value is HomeFolders {
	if (!value || typeof value !== 'object') return false
	const folders = value as Record<string, unknown>
	const names = HOME_FOLDER_ROLES.map((role) => folders[role])
	return names.every(isHomeFolderName) && new Set(names).size === names.length
}

// The stored role map, or the English names for an account that has none
export function homeFoldersOrLegacy(stored: unknown): HomeFolders {
	return isHomeFolders(stored) ? {...stored} : {...legacyHomeFolderNames}
}

// An account's home (owner: /Home, member: /Users/<id>)
export function homeRootForUser(userId: string = OWNER_USER_ID) {
	return userId === OWNER_USER_ID ? '/Home' : `/Users/${userId}`
}

// The account's home folders as virtual paths, in role order
export function homeFolderPaths(homeRoot: string, folders: HomeFolders = legacyHomeFolderNames) {
	return HOME_FOLDER_ROLES.map((role) => `${homeRoot}/${folders[role]}`)
}

// The role of the home folder at `virtualPath`, or undefined when it isn't one
export function homeFolderRoleForPath(
	virtualPath: string,
	homeRoot: string,
	folders: HomeFolders = legacyHomeFolderNames,
): HomeFolderRole | undefined {
	if (!virtualPath.startsWith(`${homeRoot}/`)) return undefined
	const name = virtualPath.slice(homeRoot.length + 1)
	return HOME_FOLDER_ROLES.find((role) => folders[role] === name)
}

export function isHomeFolderPath(virtualPath: string, homeRoot: string, folders?: HomeFolders) {
	return homeFolderRoleForPath(virtualPath, homeRoot, folders) !== undefined
}

// The roles whose folder kept its English name although `language` names it
// differently: on a German account, a Documents folder Titan kept because the
// user already had a Dokumente of their own. Those read as they are named on
// disk, so that no two folders in the home read the same. An account that has
// no names stored yet (`stored` undefined) hasn't been moved over, so all of
// its folders still read in its language.
export function untranslatedHomeFolderRoles(stored: unknown, language: string | undefined): HomeFolderRole[] {
	if (!isHomeFolders(stored)) return []
	const folders = stored
	const names = defaultHomeFolderNames(language)
	return HOME_FOLDER_ROLES.filter(
		(role) => folders[role] === legacyHomeFolderNames[role] && names[role] !== legacyHomeFolderNames[role],
	)
}

// What to call the home folder at `virtualPath` in `language` ("de", "de-DE"),
// or undefined when it isn't one, the language has no names of its own, or its
// role is `untranslated` (see untranslatedHomeFolderRoles). A folder already
// named in that language reads as it is.
export function localizedHomeFolderName(
	virtualPath: string,
	homeRoot: string,
	language: string | undefined,
	folders?: HomeFolders,
	untranslated: readonly HomeFolderRole[] = [],
) {
	const role = homeFolderRoleForPath(virtualPath, homeRoot, folders)
	if (!role || untranslated.includes(role)) return undefined
	return HOME_FOLDER_NAMES_BY_LANGUAGE[baseLanguage(language)]?.[role]
}

// The item as a client shows it: a home folder named in `language`, its path untouched
export function localizeHomeFolder<T extends {path: string; name: string}>(
	item: T,
	homeRoot: string,
	language: string | undefined,
	folders?: HomeFolders,
	untranslated?: readonly HomeFolderRole[],
): T {
	const name = localizedHomeFolderName(item.path, homeRoot, language, folders, untranslated)
	return name && name !== item.name ? {...item, name} : item
}

export type PathRename = {from: string; to: string}

// `path` with the first rename whose `from` is it or one of its parents
// applied, else `path` itself
export function rewriteVirtualPath(path: string, renames: readonly PathRename[]) {
	for (const {from, to} of renames) {
		if (path === from) return to
		if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`
	}
	return path
}
