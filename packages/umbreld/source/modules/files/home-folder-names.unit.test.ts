import {describe, expect, test} from 'vitest'

import {
	HOME_FOLDER_ROLES,
	defaultHomeFolderNames,
	homeFolderPaths,
	homeFolderRoleForPath,
	homeFoldersOrLegacy,
	homeRootForUser,
	isHomeFolderPath,
	isHomeFolders,
	legacyHomeFolderNames,
	localizeHomeFolder,
	localizedHomeFolderName,
	rewriteVirtualPath,
	untranslatedHomeFolderRoles,
} from './home-folder-names.ts'

const german = {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}

describe('home folder roles', () => {
	test('are the folders Titan makes in every home, in favorites order', () => {
		expect(HOME_FOLDER_ROLES).toStrictEqual(['downloads', 'documents', 'photos', 'videos'])
		expect(homeFolderPaths('/Home')).toStrictEqual([
			'/Home/Downloads',
			'/Home/Documents',
			'/Home/Photos',
			'/Home/Videos',
		])
		expect(homeFolderPaths('/Users/anna', german)).toStrictEqual([
			'/Users/anna/Downloads',
			'/Users/anna/Dokumente',
			'/Users/anna/Fotos',
			'/Users/anna/Videos',
		])
	})

	test('are named in German for German accounts and in English for any other', () => {
		expect(defaultHomeFolderNames('de')).toStrictEqual(german)
		expect(defaultHomeFolderNames('de-AT')).toStrictEqual(german)
		expect(defaultHomeFolderNames('DE_ch')).toStrictEqual(german)
		expect(defaultHomeFolderNames('en')).toStrictEqual(legacyHomeFolderNames)
		expect(defaultHomeFolderNames('fr')).toStrictEqual(legacyHomeFolderNames)
		expect(defaultHomeFolderNames(undefined)).toStrictEqual(legacyHomeFolderNames)
		// Every account gets its own copy
		expect(defaultHomeFolderNames('en')).not.toBe(legacyHomeFolderNames)
	})

	test('fall back to the English names for an account that has none stored', () => {
		expect(homeFoldersOrLegacy(undefined)).toStrictEqual(legacyHomeFolderNames)
		expect(homeFoldersOrLegacy(german)).toStrictEqual(german)
		expect(homeFoldersOrLegacy({...german, photos: ''})).toStrictEqual(legacyHomeFolderNames)
		expect(homeFoldersOrLegacy({...german, photos: '../Fotos'})).toStrictEqual(legacyHomeFolderNames)
		expect(homeFoldersOrLegacy({...german, photos: 'Dokumente'})).toStrictEqual(legacyHomeFolderNames)
		expect(isHomeFolders({documents: 'Dokumente'})).toBe(false)
		expect(isHomeFolders(german)).toBe(true)
	})

	test('root at the account’s own home', () => {
		expect(homeRootForUser()).toBe('/Home')
		expect(homeRootForUser('anna')).toBe('/Users/anna')
		expect(isHomeFolderPath('/Home/Documents', '/Home')).toBe(true)
		expect(isHomeFolderPath('/Users/anna/Photos', '/Users/anna')).toBe(true)
		expect(isHomeFolderPath('/Home/Photos', '/Users/anna')).toBe(false)
		expect(isHomeFolderPath('/Home', '/Home')).toBe(false)
		expect(isHomeFolderPath('/Home/Taxes/Documents', '/Home')).toBe(false)
		expect(isHomeFolderPath('/Home/documents', '/Home')).toBe(false)
		expect(isHomeFolderPath('/Home/toString', '/Home')).toBe(false)
	})

	test('follow the account’s own names', () => {
		expect(homeFolderRoleForPath('/Home/Fotos', '/Home', german)).toBe('photos')
		expect(homeFolderRoleForPath('/Home/Photos', '/Home', german)).toBeUndefined()
		// A German account whose Dokumente was the user's own keeps Documents for the role
		const conflict = {...german, documents: 'Documents'}
		expect(homeFolderRoleForPath('/Home/Documents', '/Home', conflict)).toBe('documents')
		expect(homeFolderRoleForPath('/Home/Dokumente', '/Home', conflict)).toBeUndefined()
	})
})

describe('localized home folder names', () => {
	test('read in German', () => {
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'de')).toBe('Dokumente')
		expect(localizedHomeFolderName('/Home/Photos', '/Home', 'de-DE')).toBe('Fotos')
		expect(localizedHomeFolderName('/Users/anna/Videos', '/Users/anna', 'de')).toBe('Videos')
		expect(localizedHomeFolderName('/Users/anna/Downloads', '/Users/anna', 'de')).toBe('Downloads')
		expect(localizedHomeFolderName('/Home/Fotos', '/Home', 'de', german)).toBe('Fotos')
	})

	test('read in English for an English account, whatever the names on disk', () => {
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'en')).toBe('Documents')
		expect(localizedHomeFolderName('/Home/Dokumente', '/Home', 'en', german)).toBe('Documents')
	})

	test('leave unknown languages and other folders alone', () => {
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'xx')).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Documents', '/Home', undefined)).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Music', '/Home', 'de')).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Taxes/Documents', '/Home', 'de')).toBeUndefined()
		// The user's own Documents beside Titan's Dokumente
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'de', german)).toBeUndefined()
	})

	test("leave a folder that kept its English name beside the user's own German one as it is", () => {
		const conflict = {...german, documents: 'Documents'}
		expect(untranslatedHomeFolderRoles(conflict, 'de')).toStrictEqual(['documents'])
		expect(untranslatedHomeFolderRoles(german, 'de')).toStrictEqual([])
		expect(untranslatedHomeFolderRoles(legacyHomeFolderNames, 'en')).toStrictEqual([])
		// An account not moved over yet still reads in its language
		expect(untranslatedHomeFolderRoles(undefined, 'de')).toStrictEqual([])
		const untranslated = untranslatedHomeFolderRoles(conflict, 'de')
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'de', conflict, untranslated)).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Fotos', '/Home', 'de', conflict, untranslated)).toBe('Fotos')
		const documents = {name: 'Documents', path: '/Home/Documents'}
		expect(localizeHomeFolder(documents, '/Home', 'de', conflict, untranslated)).toBe(documents)
	})

	test('rename only the item handed to clients, never its path', () => {
		const documents = {name: 'Documents', path: '/Home/Documents', type: 'directory'}
		expect(localizeHomeFolder(documents, '/Home', 'de')).toStrictEqual({
			name: 'Dokumente',
			path: '/Home/Documents',
			type: 'directory',
		})
		expect(documents.name).toBe('Documents')
		expect(localizeHomeFolder(documents, '/Home', 'en')).toBe(documents)
		const fotos = {name: 'Fotos', path: '/Home/Fotos'}
		expect(localizeHomeFolder(fotos, '/Home', 'de', german)).toBe(fotos)
		const taxes = {name: 'Taxes', path: '/Home/Taxes'}
		expect(localizeHomeFolder(taxes, '/Home', 'de')).toBe(taxes)
	})
})

describe('rewriteVirtualPath()', () => {
	const renames = [
		{from: '/Home/Documents', to: '/Home/Dokumente'},
		{from: '/Users/anna/Photos', to: '/Users/anna/Fotos'},
	]

	test('moves the folder and everything in it', () => {
		expect(rewriteVirtualPath('/Home/Documents', renames)).toBe('/Home/Dokumente')
		expect(rewriteVirtualPath('/Home/Documents/Taxes/2025.pdf', renames)).toBe('/Home/Dokumente/Taxes/2025.pdf')
		expect(rewriteVirtualPath('/Users/anna/Photos/Pixel 9', renames)).toBe('/Users/anna/Fotos/Pixel 9')
	})

	test('leaves everything else as it is', () => {
		for (const path of [
			'/Home',
			'/Home/Documents2',
			'/Home/Documents copy/a',
			'/Home/Taxes/Documents',
			'/Users/anna/Documents',
			'/Users/bob/Photos',
			'/External/Documents',
		]) {
			expect(rewriteVirtualPath(path, renames)).toBe(path)
		}
	})

	test('is idempotent', () => {
		const once = rewriteVirtualPath('/Home/Documents/a', renames)
		expect(rewriteVirtualPath(once, renames)).toBe(once)
	})
})
