import type {TFunction} from 'i18next'
import {describe, expect, test} from 'vitest'

import {homeFolderNameKey, localizedFolderName} from './localized-folder-name'

const german: Record<string, string> = {
	'files-home-folder.documents': 'Dokumente',
	'files-home-folder.downloads': 'Downloads',
	'files-home-folder.photos': 'Fotos',
	'files-home-folder.videos': 'Videos',
}
const t = ((key: string) => german[key] ?? key) as unknown as TFunction

describe('homeFolderNameKey', () => {
	test('names the four folders Titan makes in the home', () => {
		expect(homeFolderNameKey('/Home/Documents', '/Home')).toBe('files-home-folder.documents')
		expect(homeFolderNameKey('/Home/Downloads', '/Home')).toBe('files-home-folder.downloads')
		expect(homeFolderNameKey('/Home/Photos', '/Home')).toBe('files-home-folder.photos')
		expect(homeFolderNameKey('/Home/Videos', '/Home')).toBe('files-home-folder.videos')
	})

	test('goes by the account’s own home', () => {
		expect(homeFolderNameKey('/Users/anna/Photos', '/Users/anna')).toBe('files-home-folder.photos')
		expect(homeFolderNameKey('/Home/Photos', '/Users/anna')).toBeUndefined()
	})

	test('leaves every other folder alone', () => {
		expect(homeFolderNameKey('/Home', '/Home')).toBeUndefined()
		expect(homeFolderNameKey('/Home/Documents/Photos', '/Home')).toBeUndefined()
		expect(homeFolderNameKey('/Home/documents', '/Home')).toBeUndefined()
		expect(homeFolderNameKey('/Home/Music', '/Home')).toBeUndefined()
		expect(homeFolderNameKey('/External/usb/Documents', '/Home')).toBeUndefined()
		expect(homeFolderNameKey('/Home/constructor', '/Home')).toBeUndefined()
	})
})

describe('localizedFolderName', () => {
	test('translates a home folder', () => {
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', t})).toBe('Dokumente')
		expect(localizedFolderName('/Users/anna/Photos', {homePath: '/Users/anna', t})).toBe('Fotos')
	})

	test('goes by the path, so a name the server already translated is not translated again', () => {
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', t, fallback: 'Dokumente'})).toBe('Dokumente')
		const english = ((key: string) =>
			key === 'files-home-folder.documents' ? 'Documents' : key) as unknown as TFunction
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', t: english, fallback: 'Dokumente'})).toBe(
			'Documents',
		)
	})

	test('names anything else by its fallback, else its last segment', () => {
		expect(localizedFolderName('/Home/Documents/Taxes', {homePath: '/Home', t})).toBe('Taxes')
		expect(localizedFolderName('/Home/Music', {homePath: '/Home', t, fallback: 'My music'})).toBe('My music')
		expect(localizedFolderName('/Home/Documents/Documents', {homePath: '/Home', t})).toBe('Documents')
	})
})
