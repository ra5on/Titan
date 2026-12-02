import type {TFunction} from 'i18next'
import {describe, expect, test} from 'vitest'

import {
	currentHomeRelativePath,
	homeFolderNameKey,
	homeFolderPaths,
	homeFolderRole,
	homeFolderRoleByName,
	LEGACY_HOME_FOLDERS,
	localizedFolderName,
} from './localized-folder-name'

const germanFolders = {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}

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

describe('home folder roles', () => {
	test('follow the names the account has on disk', () => {
		expect(homeFolderRole('/Home/Fotos', '/Home', germanFolders)).toBe('photos')
		expect(homeFolderRole('/Users/anna/Dokumente', '/Users/anna', germanFolders)).toBe('documents')
		expect(homeFolderRole('/Home/Photos', '/Home', germanFolders)).toBeUndefined()
		expect(homeFolderNameKey('/Home/Dokumente', '/Home', germanFolders)).toBe('files-home-folder.documents')
		expect(homeFolderPaths('/Home', germanFolders)).toStrictEqual([
			'/Home/Downloads',
			'/Home/Dokumente',
			'/Home/Fotos',
			'/Home/Videos',
		])
	})

	test('are the English names when the server says nothing', () => {
		expect(homeFolderRole('/Home/Photos', '/Home')).toBe('photos')
		expect(homeFolderPaths('/Home')).toStrictEqual(homeFolderPaths('/Home', LEGACY_HOME_FOLDERS))
	})

	test('read in the UI language whatever the name on disk', () => {
		expect(localizedFolderName('/Home/Fotos', {homePath: '/Home', homeFolders: germanFolders, t})).toBe('Fotos')
		const english = ((key: string) => (key === 'files-home-folder.photos' ? 'Photos' : key)) as unknown as TFunction
		expect(localizedFolderName('/Home/Fotos', {homePath: '/Home', homeFolders: germanFolders, t: english})).toBe(
			'Photos',
		)
		// The user's own Documents beside Titan's Dokumente keeps its name
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', homeFolders: germanFolders, t})).toBe('Documents')
		// A German account whose Dokumente is the user's own keeps Titan's Documents. The server
		// says it reads as named, so no two folders read Dokumente.
		const conflict = {...germanFolders, documents: 'Documents'}
		const untranslated = ['documents'] as const
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', homeFolders: conflict, untranslated, t})).toBe(
			'Documents',
		)
		expect(localizedFolderName('/Home/Fotos', {homePath: '/Home', homeFolders: conflict, untranslated, t})).toBe(
			'Fotos',
		)
		expect(homeFolderNameKey('/Home/Documents', '/Home', conflict, untranslated)).toBeUndefined()
		// A server that doesn't say translates every home folder
		expect(localizedFolderName('/Home/Documents', {homePath: '/Home', homeFolders: conflict, t})).toBe('Dokumente')
	})

	test('are recognised by any name Titan gives them, in any home', () => {
		expect(homeFolderRoleByName('/Users/anna/Fotos', '/Users/anna')).toBe('photos')
		expect(homeFolderRoleByName('/Home/Photos', '/Home')).toBe('photos')
		expect(homeFolderRoleByName('/Home/Dokumente', '/Home')).toBe('documents')
		expect(homeFolderRoleByName('/Home/Videos', '/Home')).toBe('videos')
		expect(homeFolderRoleByName('/Home/Music', '/Home')).toBeUndefined()
		expect(homeFolderRoleByName('/Home/Fotos/Fotos', '/Home')).toBeUndefined()
	})
})

describe('currentHomeRelativePath', () => {
	test('restores a snapshot from before the rename into the renamed folder', () => {
		expect(currentHomeRelativePath('Documents/Notes', germanFolders)).toBe('Dokumente/Notes')
		expect(currentHomeRelativePath('Photos', germanFolders)).toBe('Fotos')
	})

	test('leaves everything else where it was', () => {
		expect(currentHomeRelativePath('Documents/Notes')).toBe('Documents/Notes')
		expect(currentHomeRelativePath('Dokumente/Notes', germanFolders)).toBe('Dokumente/Notes')
		expect(currentHomeRelativePath('Downloads/x', germanFolders)).toBe('Downloads/x')
		expect(currentHomeRelativePath('Music/Documents', germanFolders)).toBe('Music/Documents')
		expect(currentHomeRelativePath('', germanFolders)).toBe('')
	})
})
