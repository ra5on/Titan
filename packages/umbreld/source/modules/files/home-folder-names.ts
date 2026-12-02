import {OWNER_USER_ID} from '../user/constants.ts'

// The folders Titan makes in every account's home. On disk, and in every path
// the API takes or returns, they keep these English names: apps rely on them
// (/Home/Downloads). Only the `name` handed to clients reads in the account's
// language, so every client (the web UI, the mobile apps) shows the same.
// Keep in sync with packages/ui/src/features/files/utils/localized-folder-name.ts.
export const HOME_FOLDER_NAMES = ['Downloads', 'Documents', 'Photos', 'Videos'] as const

type HomeFolderName = (typeof HOME_FOLDER_NAMES)[number]

// Languages without an entry (English among them) keep the names on disk
const LOCALIZED_HOME_FOLDER_NAMES: Record<string, Record<HomeFolderName, string>> = {
	de: {Downloads: 'Downloads', Documents: 'Dokumente', Photos: 'Fotos', Videos: 'Videos'},
}

// An account's home (owner: /Home, member: /Users/<id>)
export function homeRootForUser(userId: string = OWNER_USER_ID) {
	return userId === OWNER_USER_ID ? '/Home' : `/Users/${userId}`
}

// The folder's name on disk when `virtualPath` is one of the home folders, else undefined
function homeFolderName(virtualPath: string, homeRoot: string): HomeFolderName | undefined {
	if (!virtualPath.startsWith(`${homeRoot}/`)) return undefined
	const name = virtualPath.slice(homeRoot.length + 1)
	return (HOME_FOLDER_NAMES as readonly string[]).includes(name) ? (name as HomeFolderName) : undefined
}

export function isHomeFolderPath(virtualPath: string, homeRoot: string) {
	return homeFolderName(virtualPath, homeRoot) !== undefined
}

// What to call the home folder at `virtualPath` in `language` ("de", "de-DE"),
// or undefined when it isn't one or the language keeps the names on disk
export function localizedHomeFolderName(virtualPath: string, homeRoot: string, language?: string) {
	const name = homeFolderName(virtualPath, homeRoot)
	if (!name || !language) return undefined
	const table = LOCALIZED_HOME_FOLDER_NAMES[language.toLowerCase().split(/[-_]/)[0]]
	return table?.[name]
}

// The item as a client shows it: a home folder renamed into `language`, its path untouched
export function localizeHomeFolder<T extends {path: string; name: string}>(
	item: T,
	homeRoot: string,
	language?: string,
): T {
	const name = localizedHomeFolderName(item.path, homeRoot, language)
	return name && name !== item.name ? {...item, name} : item
}
