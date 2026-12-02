import nodePath from 'node:path'

import fse from 'fs-extra'
import {afterAll, beforeAll, expect, test, vi} from 'vitest'

import type Umbreld from '../../index.ts'
import temporaryDirectory from '../utilities/temporary-directory.ts'
import Files from './files.ts'
import type {HomeFolders} from './home-folder-names.ts'

const temporary = temporaryDirectory()

beforeAll(temporary.createRoot)
afterAll(temporary.destroyRoot)

async function createFiles() {
	const dataDirectory = await temporary.create()
	const accounts = new Map<string, {homeFolders?: HomeFolders; favorites?: string[]}>([
		['0', {}],
		['Anna', {}],
	])
	const user = {
		getAccountHomeFolders: vi.fn(async (userId: string) => accounts.get(userId)?.homeFolders),
		setAccountHomeFolders: vi.fn(async (userId: string, homeFolders: HomeFolders) => {
			accounts.get(userId)!.homeFolders = homeFolders
		}),
		updateAccountFavorites: vi.fn(async (userId: string, update: (favorites?: string[]) => string[] | undefined) => {
			const favorites = update(accounts.get(userId)!.favorites)
			if (favorites) accounts.get(userId)!.favorites = favorites
		}),
	}
	const files = new Files({
		dataDirectory,
		logger: {createChildLogger: () => ({log: vi.fn(), error: vi.fn()})},
		eventBus: {emit: vi.fn()},
		user,
		store: {get: vi.fn(async (key: string) => (key === 'files.favorites' ? accounts.get('0')!.favorites : undefined))},
	} as unknown as Umbreld)
	Object.assign(files, {
		chownSystemPath: vi.fn(async () => {}),
		watcher: {addPath: vi.fn(async () => {})},
		fileIndex: {addRoot: vi.fn(async () => {})},
	})
	return {files, accounts, home: nodePath.join(dataDirectory, 'home'), dataDirectory}
}

test('a German owner gets Dokumente and Fotos at registration, with them as favorites', async () => {
	const {files, accounts, home} = await createFiles()
	// Nothing is made before registration
	await files.firstRun()
	expect(await fse.pathExists(home)).toBe(false)

	await files.setUpOwnerHomeFolders('de')

	expect((await fse.readdir(home)).sort()).toStrictEqual(['Dokumente', 'Downloads', 'Fotos', 'Videos'])
	expect(accounts.get('0')).toStrictEqual({
		homeFolders: {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'},
		favorites: ['/Home/Downloads', '/Home/Dokumente', '/Home/Fotos', '/Home/Videos'],
	})
	expect(await files.homeFolderPath('0', 'photos')).toBe('/Home/Fotos')
	// Done once
	await files.setUpOwnerHomeFolders('en')
	expect(await files.homeFolderPath('0', 'photos')).toBe('/Home/Fotos')
})

test('empty English folders from an earlier start make way, ones with something in them stay', async () => {
	const {files, accounts, home} = await createFiles()
	await fse.ensureDir(nodePath.join(home, 'Documents'))
	await fse.outputFile(nodePath.join(home, 'Photos/beach.jpg'), 'jpeg')

	await files.setUpOwnerHomeFolders('de-DE')

	expect((await fse.readdir(home)).sort()).toStrictEqual(['Dokumente', 'Downloads', 'Photos', 'Videos'])
	expect(accounts.get('0')!.homeFolders).toStrictEqual({
		downloads: 'Downloads',
		documents: 'Dokumente',
		photos: 'Photos',
		videos: 'Videos',
	})
})

test('an English owner keeps the English names', async () => {
	const {files, home} = await createFiles()
	await files.setUpOwnerHomeFolders('en')
	expect((await fse.readdir(home)).sort()).toStrictEqual(['Documents', 'Downloads', 'Photos', 'Videos'])
})

test("a member's skeleton follows the member's home folders", async () => {
	const {files, accounts, dataDirectory} = await createFiles()
	accounts.get('Anna')!.homeFolders = {
		downloads: 'Downloads',
		documents: 'Dokumente',
		photos: 'Fotos',
		videos: 'Videos',
	}

	await files.createMemberDirectories('Anna')

	expect((await fse.readdir(nodePath.join(dataDirectory, 'members/Anna/home'))).sort()).toStrictEqual([
		'Dokumente',
		'Downloads',
		'Fotos',
		'Videos',
	])
})

test('an account without stored names has the English ones', async () => {
	const {files} = await createFiles()
	expect(await files.homeFolders('Anna')).toStrictEqual({
		downloads: 'Downloads',
		documents: 'Documents',
		photos: 'Photos',
		videos: 'Videos',
	})
	expect(await files.homeFolderPath('Anna', 'documents')).toBe('/Users/Anna/Documents')
})
