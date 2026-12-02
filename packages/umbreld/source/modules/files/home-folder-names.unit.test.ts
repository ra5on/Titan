import {describe, expect, test} from 'vitest'

import {
	HOME_FOLDER_NAMES,
	homeRootForUser,
	isHomeFolderPath,
	localizeHomeFolder,
	localizedHomeFolderName,
} from './home-folder-names.ts'

describe('home folder names', () => {
	test('are the folders Titan makes in every home', () => {
		expect(HOME_FOLDER_NAMES).toStrictEqual(['Downloads', 'Documents', 'Photos', 'Videos'])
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

	test('read in German', () => {
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'de')).toBe('Dokumente')
		expect(localizedHomeFolderName('/Home/Photos', '/Home', 'de-DE')).toBe('Fotos')
		expect(localizedHomeFolderName('/Users/anna/Videos', '/Users/anna', 'de')).toBe('Videos')
		expect(localizedHomeFolderName('/Users/anna/Downloads', '/Users/anna', 'de')).toBe('Downloads')
	})

	test('keep their names on disk in English, unknown languages and elsewhere', () => {
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'en')).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Documents', '/Home', 'xx')).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Documents', '/Home', undefined)).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Music', '/Home', 'de')).toBeUndefined()
		expect(localizedHomeFolderName('/Home/Taxes/Documents', '/Home', 'de')).toBeUndefined()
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
		const taxes = {name: 'Taxes', path: '/Home/Taxes'}
		expect(localizeHomeFolder(taxes, '/Home', 'de')).toBe(taxes)
	})
})
