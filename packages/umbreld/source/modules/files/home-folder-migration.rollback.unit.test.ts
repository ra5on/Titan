import os from 'node:os'
import nodePath from 'node:path'

import fse from 'fs-extra'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'

import type Umbreld from '../../index.ts'
import FileStore from '../utilities/file-store.ts'
import {migrateHomeFolders} from './home-folder-migration.ts'

// Renames into these names fail, as one onto a busy mount point does
const failingTargets = vi.hoisted(() => new Set<string>())
vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>()
	const rename = async (from: string, to: string) => {
		if (failingTargets.has(nodePath.basename(to))) {
			throw Object.assign(new Error(`EBUSY: resource busy, rename '${from}'`), {code: 'EBUSY'})
		}
		return actual.rename(from, to)
	}
	return {...actual, rename, default: {...actual, rename}}
})

let directory: string
beforeEach(async () => {
	directory = await fse.mkdtemp(nodePath.join(os.tmpdir(), 'titan-home-folders-rollback-'))
	failingTargets.clear()
})
afterEach(async () => {
	await fse.remove(directory)
})

async function createUmbreld() {
	const store = new FileStore<any>({filePath: nodePath.join(directory, 'umbrel.yaml')})
	await store.overwrite({
		user: {name: 'Titan', hashedPassword: 'x', language: 'de'},
		files: {favorites: ['/Home/Documents', '/Home/Photos']},
	})
	const umbreld = {
		dataDirectory: directory,
		store,
		logger: {createChildLogger: () => ({log: vi.fn(), error: vi.fn()})},
		user: {
			exists: async () => true,
			getAccountLanguage: async () => 'de',
			getAccountHomeFolders: async () => store.get('homeFolders'),
			listMembers: async () => [],
		},
		files: {homeSystemDirectory: () => nodePath.join(directory, 'home'), chownSystemPath: vi.fn(async () => {})},
	}
	return {umbreld: umbreld as unknown as Umbreld, store}
}

test('renames the folders back and waits for the next start when one rename fails', async () => {
	const {umbreld, store} = await createUmbreld()
	const home = nodePath.join(directory, 'home')
	for (const name of ['Documents', 'Photos']) await fse.ensureDir(nodePath.join(home, name))
	failingTargets.add('Fotos')

	await migrateHomeFolders(umbreld)

	expect((await fse.readdir(home)).sort()).toStrictEqual(['Documents', 'Photos'])
	expect(await store.get('homeFolders')).toBeUndefined()
	expect(await store.get('files.favorites')).toStrictEqual(['/Home/Documents', '/Home/Photos'])
	expect(await store.get('pendingHomeFolderRewrites')).toBeUndefined()

	// The next start, with the mount point free again, moves the account over
	failingTargets.clear()
	await migrateHomeFolders(umbreld)
	expect((await fse.readdir(home)).sort()).toStrictEqual(['Dokumente', 'Fotos'])
	expect(await store.get('files.favorites')).toStrictEqual(['/Home/Dokumente', '/Home/Fotos'])
})

test('keeps what it could not rename back as the folder for its role', async () => {
	const {umbreld, store} = await createUmbreld()
	const home = nodePath.join(directory, 'home')
	for (const name of ['Documents', 'Photos']) await fse.ensureDir(nodePath.join(home, name))
	failingTargets.add('Fotos')
	failingTargets.add('Documents')

	await migrateHomeFolders(umbreld)

	expect((await fse.readdir(home)).sort()).toStrictEqual(['Dokumente', 'Photos'])
	expect(await store.get('homeFolders')).toStrictEqual({
		downloads: 'Downloads',
		documents: 'Dokumente',
		photos: 'Photos',
		videos: 'Videos',
	})
	expect(await store.get('files.favorites')).toStrictEqual(['/Home/Dokumente', '/Home/Photos'])
})
