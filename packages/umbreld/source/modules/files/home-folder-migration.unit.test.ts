import {createHash} from 'node:crypto'
import os from 'node:os'
import nodePath from 'node:path'

import fse from 'fs-extra'
import yaml from 'js-yaml'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

import type Umbreld from '../../index.ts'
import FileStore from '../utilities/file-store.ts'
import {
	PHOTOS_SOURCES_TABLE_SQL,
	STALE_TRASH_CLAIM_MS,
	SELECT_SCOPE_PATHS_SQL,
	type ScopePathsDatabase,
	UPDATE_SCOPE_PATHS_SQL,
	decideHomeFolder,
	hasTrashClaims,
	homeFolderRenames,
	migrateHomeFolders,
	planHomeFolders,
	rewriteAppSettings,
	rewriteMachineDefinitions,
	rewritePhotosScopePaths,
	rewriteStorePaths,
	replaceFile,
	rewriteTrashMeta,
} from './home-folder-migration.ts'
import {legacyHomeFolderNames} from './home-folder-names.ts'

const german = {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}
const ownerRenames = [
	{from: '/Home/Documents', to: '/Home/Dokumente'},
	{from: '/Home/Photos', to: '/Home/Fotos'},
]

let directory: string
beforeEach(async () => {
	directory = await fse.mkdtemp(nodePath.join(os.tmpdir(), 'titan-home-folders-'))
})
afterEach(async () => {
	await fse.remove(directory)
})

describe('decideHomeFolder()', () => {
	test('renames the English folder, adopts or makes the new one, and never replaces one', () => {
		expect(decideHomeFolder({legacy: 'directory', target: 'none'})).toBe('rename')
		expect(decideHomeFolder({legacy: 'directory', target: 'directory'})).toBe('keep')
		expect(decideHomeFolder({legacy: 'directory', target: 'other'})).toBe('keep')
		expect(decideHomeFolder({legacy: 'none', target: 'directory'})).toBe('adopt')
		expect(decideHomeFolder({legacy: 'none', target: 'none'})).toBe('create')
	})

	test('never moves or makes anything over what isn’t a real folder', () => {
		// A symlinked or file Documents keeps its role, and nothing is made beside it
		expect(decideHomeFolder({legacy: 'other', target: 'none'})).toBe('keep')
		expect(decideHomeFolder({legacy: 'other', target: 'directory'})).toBe('keep')
		// A file or symlink Dokumente is not adopted
		expect(decideHomeFolder({legacy: 'none', target: 'other'})).toBe('keep')
	})
})

describe('planHomeFolders()', () => {
	test('renames Documents and Photos of a German account', () => {
		const existing = new Set(['Documents', 'Photos', 'Videos', 'Downloads'])
		const {folders, steps} = planHomeFolders('de', (name) => (existing.has(name) ? 'directory' : 'none'))
		expect(folders).toStrictEqual(german)
		expect(steps).toStrictEqual([
			{role: 'documents', decision: 'rename', from: 'Documents', to: 'Dokumente'},
			{role: 'photos', decision: 'rename', from: 'Photos', to: 'Fotos'},
		])
		expect(homeFolderRenames('0', steps)).toStrictEqual(ownerRenames)
		expect(homeFolderRenames('Anna', steps)).toStrictEqual([
			{from: '/Users/Anna/Documents', to: '/Users/Anna/Dokumente'},
			{from: '/Users/Anna/Photos', to: '/Users/Anna/Fotos'},
		])
	})

	test("keeps the English folder for a role whose German name is the user's own folder", () => {
		const existing = new Set(['Documents', 'Dokumente', 'Photos'])
		const {folders, steps} = planHomeFolders('de-DE', (name) => (existing.has(name) ? 'directory' : 'none'))
		expect(folders).toStrictEqual({...german, documents: 'Documents'})
		expect(steps.map(({decision}) => decision)).toStrictEqual(['keep', 'rename'])
		expect(homeFolderRenames('0', steps)).toStrictEqual([{from: '/Home/Photos', to: '/Home/Fotos'}])
	})

	test('adopts folders a start stopped half way already renamed, and makes missing ones', () => {
		const existing = new Set(['Dokumente'])
		const {folders, steps} = planHomeFolders('de', (name) => (existing.has(name) ? 'directory' : 'none'))
		expect(folders).toStrictEqual(german)
		expect(steps.map(({decision}) => decision)).toStrictEqual(['adopt', 'create'])
		// Paths still pointing at the adopted folder's English name follow along; a new one has none
		expect(homeFolderRenames('0', steps)).toStrictEqual([ownerRenames[0]])
	})

	test('keeps the English role for a Documents that is a symlink or a file', () => {
		const {folders, steps} = planHomeFolders('de', (name) =>
			name === 'Documents' ? 'other' : name === 'Photos' ? 'directory' : 'none',
		)
		expect(folders).toStrictEqual({...german, documents: 'Documents'})
		expect(steps.map(({decision}) => decision)).toStrictEqual(['keep', 'rename'])
		expect(homeFolderRenames('0', steps)).toStrictEqual([ownerRenames[1]])
	})

	test('leaves English accounts as they are', () => {
		expect(planHomeFolders('en', () => 'directory')).toStrictEqual({folders: legacyHomeFolderNames, steps: []})
		expect(planHomeFolders(undefined, () => 'directory').steps).toStrictEqual([])
	})
})

describe('rewriteStorePaths()', () => {
	test('moves every stored path into the renamed folders along', () => {
		const store = {
			files: {
				favorites: ['/Home/Downloads', '/Home/Documents', '/Home/Photos/Holiday'],
				shares: [
					{name: 'Documents', path: '/Home/Documents'},
					{name: 'Anna', path: '/Users/Anna', userId: 'Anna'},
				],
				memberShares: [{path: '/Home/Photos/Family', sharedWith: 'all'}],
				cloud: {
					accounts: [],
					syncs: [
						{id: 'a', destination: {path: '/Home/Documents/Drive'}},
						{id: 'b', destination: {path: '/External/x'}},
					],
				},
				networkStorage: [],
			},
			members: [
				{id: 'Anna', favorites: ['/Users/Anna/Photos', '/Home/Documents/Shared']},
				{id: 'Bob', deleted: true},
			],
			backups: {repositories: [], ignore: ['/Home/Documents/Cache', '/Home/Downloads']},
			mcp: {enabled: true, tokens: {}, permissions: {files: ['/Home/Photos', '/External/Disk']}},
		}
		expect(rewriteStorePaths(store, [...ownerRenames, {from: '/Users/Anna/Photos', to: '/Users/Anna/Fotos'}])).toBe(
			true,
		)
		expect(store.files.favorites).toStrictEqual(['/Home/Downloads', '/Home/Dokumente', '/Home/Fotos/Holiday'])
		// The share keeps its name
		expect(store.files.shares[0]).toStrictEqual({name: 'Documents', path: '/Home/Dokumente'})
		expect(store.files.shares[1].path).toBe('/Users/Anna')
		expect(store.files.memberShares[0].path).toBe('/Home/Fotos/Family')
		expect(store.files.cloud.syncs.map(({destination}) => destination.path)).toStrictEqual([
			'/Home/Dokumente/Drive',
			'/External/x',
		])
		expect(store.members[0].favorites).toStrictEqual(['/Users/Anna/Fotos', '/Home/Dokumente/Shared'])
		expect(store.backups.ignore).toStrictEqual(['/Home/Dokumente/Cache', '/Home/Downloads'])
		expect(store.mcp.permissions.files).toStrictEqual(['/Home/Fotos', '/External/Disk'])

		// Running it again changes nothing
		const once = structuredClone(store)
		expect(rewriteStorePaths(store, ownerRenames)).toBe(false)
		expect(store).toStrictEqual(once)
	})

	test('copes with a store that has little in it', () => {
		const store = {mcp: {permissions: {files: 'all'}}}
		expect(rewriteStorePaths(store, ownerRenames)).toBe(false)
		expect(rewriteStorePaths({}, ownerRenames)).toBe(false)
		expect(store.mcp.permissions.files).toBe('all')
	})
})

describe('per-file stores', () => {
	test('rewrites the folders apps are given', async () => {
		const settingsPath = nodePath.join(directory, 'app-data/immich/settings.yml')
		await fse.outputFile(
			settingsPath,
			yaml.dump({
				autoStart: true,
				customMounts: [{serviceName: 'server', targetPath: '/photos', sourcePath: '/Home/Photos', readOnly: true}],
				folderAccess: [
					{id: 'library', sourcePath: '/Home/Documents/Library'},
					{id: 'other', sourcePath: '/External/Disk'},
				],
			}),
		)
		await fse.chmod(settingsPath, 0o640)
		await fse.outputFile(nodePath.join(directory, 'app-data/other/settings.yml'), yaml.dump({autoStart: false}))
		await fse.ensureDir(nodePath.join(directory, 'app-data/no-settings'))

		expect(await rewriteAppSettings(directory, ownerRenames)).toStrictEqual(['immich'])
		const settings = yaml.load(await fse.readFile(settingsPath, 'utf8')) as any
		expect(settings.autoStart).toBe(true)
		expect(settings.customMounts[0].sourcePath).toBe('/Home/Fotos')
		expect(settings.folderAccess.map(({sourcePath}: {sourcePath: string}) => sourcePath)).toStrictEqual([
			'/Home/Dokumente/Library',
			'/External/Disk',
		])
		expect((await fse.stat(settingsPath)).mode & 0o777).toBe(0o640)
		expect(await rewriteAppSettings(directory, ownerRenames)).toStrictEqual([])
		expect(await rewriteAppSettings(nodePath.join(directory, 'missing'), ownerRenames)).toStrictEqual([])
	})

	test("leaves a file it can't read or parse alone and goes on with the rest", async () => {
		const logger = {log: vi.fn(), error: vi.fn()}
		await fse.outputFile(nodePath.join(directory, 'app-data/a-broken/settings.yml'), 'folderAccess: [:')
		await fse.outputFile(
			nodePath.join(directory, 'app-data/b-good/settings.yml'),
			yaml.dump({folderAccess: [{id: 'x', sourcePath: '/Home/Documents'}]}),
		)
		await fse.outputFile(nodePath.join(directory, 'machines/a-broken/machine.yaml'), 'folderShares: [:')
		await fse.outputFile(
			nodePath.join(directory, 'machines/b-good/machine.yaml'),
			yaml.dump({folderShares: [{path: '/Home/Photos', tag: 'p', readOnly: true}]}),
		)

		expect(await rewriteAppSettings(directory, ownerRenames, logger)).toStrictEqual(['b-good'])
		expect(await rewriteMachineDefinitions(directory, ownerRenames, logger)).toStrictEqual(['b-good'])
		expect(logger.error).toHaveBeenCalledTimes(2)
		expect(await fse.readFile(nodePath.join(directory, 'app-data/a-broken/settings.yml'), 'utf8')).toBe(
			'folderAccess: [:',
		)
	})

	test('keeps the mode and owner of a file it rewrites', async () => {
		const path = nodePath.join(directory, 'file.json')
		await fse.outputFile(path, '{}', {mode: 0o604})
		await fse.chmod(path, 0o604)
		const before = await fse.stat(path)
		await replaceFile(path, '{"a":1}')
		const after = await fse.stat(path)
		expect(await fse.readFile(path, 'utf8')).toBe('{"a":1}')
		expect([after.mode & 0o777, after.uid, after.gid]).toStrictEqual([0o604, before.uid, before.gid])
		expect(await fse.readdir(directory)).toStrictEqual(['file.json'])
	})

	test("rewrites machines' shared folders and install images", async () => {
		const definitionPath = nodePath.join(directory, 'machines/vm1/machine.yaml')
		await fse.outputFile(
			definitionPath,
			yaml.dump({
				id: 'vm1',
				folderShares: [{path: '/Home/Documents/Shared', tag: 'docs', readOnly: false}],
				installSource: {imagePath: '/Home/Downloads/debian.iso'},
			}),
			{mode: 0o600},
		)
		const isoPath = nodePath.join(directory, 'machines/vm2/machine.yaml')
		await fse.outputFile(isoPath, yaml.dump({id: 'vm2', installSource: {imagePath: '/Home/Documents/os.iso'}}))
		// A machine still being made is left alone
		await fse.outputFile(
			nodePath.join(directory, 'machines/.staging/machine.yaml'),
			yaml.dump({folderShares: [{path: '/Home/Documents'}]}),
		)

		expect((await rewriteMachineDefinitions(directory, ownerRenames)).sort()).toStrictEqual(['vm1', 'vm2'])
		const definition = yaml.load(await fse.readFile(definitionPath, 'utf8')) as any
		expect(definition.folderShares[0]).toStrictEqual({path: '/Home/Dokumente/Shared', tag: 'docs', readOnly: false})
		expect(definition.installSource.imagePath).toBe('/Home/Downloads/debian.iso')
		expect((yaml.load(await fse.readFile(isoPath, 'utf8')) as any).installSource.imagePath).toBe(
			'/Home/Dokumente/os.iso',
		)
		expect((await fse.stat(definitionPath)).mode & 0o777).toBe(0o600)
		expect(await fse.readFile(nodePath.join(directory, 'machines/.staging/machine.yaml'), 'utf8')).toContain(
			'/Home/Documents',
		)
	})

	test('rewrites where trashed items go back to, for the owner and members', async () => {
		await fse.outputJson(nodePath.join(directory, 'trash-meta/report.pdf.json'), {path: '/Home/Documents/report.pdf'})
		await fse.outputJson(nodePath.join(directory, 'trash-meta/notes.txt.json'), {path: '/Home/notes.txt'})
		await fse.outputFile(nodePath.join(directory, 'trash-meta/broken.json'), '{')
		await fse.outputJson(nodePath.join(directory, 'members/Anna/trash-meta/beach.jpg.json'), {
			path: '/Users/Anna/Photos/beach.jpg',
		})
		const renames = [...ownerRenames, {from: '/Users/Anna/Photos', to: '/Users/Anna/Fotos'}]

		expect(await rewriteTrashMeta(directory, renames)).toBe(2)
		expect(await fse.readJson(nodePath.join(directory, 'trash-meta/report.pdf.json'))).toStrictEqual({
			path: '/Home/Dokumente/report.pdf',
		})
		expect(await fse.readJson(nodePath.join(directory, 'trash-meta/notes.txt.json'))).toStrictEqual({
			path: '/Home/notes.txt',
		})
		expect(await fse.readJson(nodePath.join(directory, 'members/Anna/trash-meta/beach.jpg.json'))).toStrictEqual({
			path: '/Users/Anna/Fotos/beach.jpg',
		})
		expect(await rewriteTrashMeta(directory, renames)).toBe(0)
	})
})

describe('rewritePhotosScopePaths()', () => {
	function fakeDatabase(rows: {id: string; account_id: string; scope_paths: string}[], {hasTable = true} = {}) {
		const statements: string[] = []
		const updates: unknown[][] = []
		const database: ScopePathsDatabase = {
			exec: (sql) => statements.push(sql),
			prepare: (sql) => ({
				all: () => {
					if (sql === PHOTOS_SOURCES_TABLE_SQL) return hasTable ? [{name: 'photos_sources'}] : []
					if (sql === SELECT_SCOPE_PATHS_SQL) return rows
					throw new Error(`Unexpected query ${sql}`)
				},
				run: (...parameters) => {
					if (sql !== UPDATE_SCOPE_PATHS_SQL) throw new Error(`Unexpected statement ${sql}`)
					updates.push(parameters)
					if (parameters[1] === 'fail') throw new Error('disk full')
				},
			}),
		}
		return {database, statements, updates}
	}

	test('rewrites the folders a source shows or leaves out, in one transaction', () => {
		const {database, statements, updates} = fakeDatabase([
			{id: 'umbrel-0', account_id: '0', scope_paths: JSON.stringify(['/Home/Photos', '/Home/Downloads'])},
			{id: 'umbrel-anna', account_id: 'Anna', scope_paths: JSON.stringify(['/Users/Anna/Pictures'])},
			{id: 'broken', account_id: '0', scope_paths: 'not json'},
		])
		expect(rewritePhotosScopePaths(database, ownerRenames)).toBe(1)
		expect(updates).toStrictEqual([[JSON.stringify(['/Home/Fotos', '/Home/Downloads']), 'umbrel-0', '0']])
		expect(statements).toStrictEqual(['BEGIN IMMEDIATE', 'COMMIT'])
	})

	test('rolls back when an update fails', () => {
		const {database, statements} = fakeDatabase([
			{id: 'fail', account_id: '0', scope_paths: JSON.stringify(['/Home/Photos'])},
		])
		expect(() => rewritePhotosScopePaths(database, ownerRenames)).toThrow('disk full')
		expect(statements).toStrictEqual(['BEGIN IMMEDIATE', 'ROLLBACK'])
	})

	test('does nothing in a database without Photos', () => {
		const {database, statements} = fakeDatabase([], {hasTable: false})
		expect(rewritePhotosScopePaths(database, ownerRenames)).toBe(0)
		expect(statements).toStrictEqual([])
	})
})

describe('hasTrashClaims()', () => {
	test('finds claims a trash move left inside the folder and on the folder itself', async () => {
		const documents = nodePath.join(directory, 'home/Documents')
		await fse.ensureDir(nodePath.join(documents, 'Taxes'))
		expect(await hasTrashClaims(documents)).toBe(false)

		const manifest = nodePath.join(documents, 'Taxes/.0123.json.umbrel-trash')
		await fse.outputJson(manifest, {version: 1, originalSystemPath: nodePath.join(documents, 'Taxes/2025.pdf')})
		expect(await hasTrashClaims(documents)).toBe(true)
		await fse.remove(manifest)

		const claimId = createHash('sha256').update(documents).digest('hex').slice(0, 32)
		await fse.outputJson(nodePath.join(directory, `home/.${claimId}.json.umbrel-trash`), {
			version: 1,
			originalSystemPath: documents,
		})
		expect(await hasTrashClaims(documents)).toBe(true)
	})

	test("doesn't wait for claims that can't be finished", async () => {
		const documents = nodePath.join(directory, 'home/Documents')
		const logger = {log: vi.fn(), error: vi.fn()}
		// A claim without a manifest, an unreadable manifest, and one for somewhere else
		await fse.outputFile(nodePath.join(documents, '.abc.umbrel-trash'), 'photo')
		await fse.outputFile(nodePath.join(documents, '.def.json.umbrel-trash'), '{')
		await fse.outputJson(nodePath.join(documents, '.ghi.json.umbrel-trash'), {originalSystemPath: '/elsewhere/x'})
		expect(await hasTrashClaims(documents, logger)).toBe(false)

		// One older than a day
		const stale = nodePath.join(documents, 'Old/.jkl.json.umbrel-trash')
		await fse.outputJson(stale, {version: 1, originalSystemPath: nodePath.join(documents, 'Old/x')})
		expect(await hasTrashClaims(documents, logger)).toBe(true)
		expect(await hasTrashClaims(documents, logger, Date.now() + STALE_TRASH_CLAIM_MS + 60_000)).toBe(false)
		expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('stale'))
	})
})

describe('migrateHomeFolders()', () => {
	type Member = {id: string; name: string; language: string; homeFolders?: unknown; favorites?: string[]}

	async function createUmbreld({
		ownerLanguage = 'de',
		registered = true,
		members = [] as Member[],
		store: initialStore = {} as Record<string, unknown>,
	} = {}) {
		const store = new FileStore<any>({filePath: nodePath.join(directory, 'umbrel.yaml')})
		await store.overwrite({
			...(registered ? {user: {name: 'Titan', hashedPassword: 'x', language: ownerLanguage}} : {}),
			members,
			...initialStore,
		})
		const logs: string[] = []
		const homeOf = (userId: string) =>
			userId === '0' ? nodePath.join(directory, 'home') : nodePath.join(directory, 'members', userId, 'home')
		const umbreld = {
			dataDirectory: directory,
			store,
			logger: {
				createChildLogger: () => ({
					log: (message: string) => logs.push(message),
					error: (message: string, error: unknown) => logs.push(`${message}: ${error}`),
				}),
			},
			user: {
				exists: async () => (await store.get('user')) !== undefined,
				getAccountLanguage: async () => (await store.get('user.language')) ?? 'en',
				getAccountHomeFolders: async () => store.get('homeFolders'),
				listMembers: async () =>
					((await store.get('members')) ?? []).filter((member: object) => !('deleted' in member)),
			},
			files: {homeSystemDirectory: homeOf, chownSystemPath: vi.fn(async () => {})},
		}
		return {umbreld: umbreld as unknown as Umbreld, store, logs, homeOf}
	}

	async function folders(path: string) {
		return (await fse.readdir(path)).sort()
	}

	test('renames a German owner’s folders and moves every reference along', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({
			store: {
				files: {favorites: ['/Home/Downloads', '/Home/Documents', '/Home/Photos', '/Home/Videos']},
				backups: {repositories: [], ignore: ['/Home/Photos/Cache']},
			},
		})
		for (const name of ['Documents', 'Photos', 'Videos', 'Downloads'])
			await fse.ensureDir(nodePath.join(homeOf('0'), name))
		await fse.outputFile(nodePath.join(homeOf('0'), 'Photos/beach.jpg'), 'jpeg')
		await fse.outputJson(nodePath.join(directory, 'trash-meta/a.json'), {path: '/Home/Documents/a'})

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Dokumente', 'Downloads', 'Fotos', 'Videos'])
		expect(await fse.readFile(nodePath.join(homeOf('0'), 'Fotos/beach.jpg'), 'utf8')).toBe('jpeg')
		expect(await store.get('homeFolders')).toStrictEqual(german)
		expect(await store.get('files.favorites')).toStrictEqual([
			'/Home/Downloads',
			'/Home/Dokumente',
			'/Home/Fotos',
			'/Home/Videos',
		])
		expect(await store.get('backups.ignore')).toStrictEqual(['/Home/Fotos/Cache'])
		expect(await fse.readJson(nodePath.join(directory, 'trash-meta/a.json'))).toStrictEqual({
			path: '/Home/Dokumente/a',
		})

		// Moved over: a second start changes nothing, even if the user makes a Documents folder
		await fse.ensureDir(nodePath.join(homeOf('0'), 'Documents'))
		await migrateHomeFolders(umbreld)
		expect(await folders(homeOf('0'))).toStrictEqual(['Documents', 'Dokumente', 'Downloads', 'Fotos', 'Videos'])
	})

	test("keeps an English folder whose German name is the user's own", async () => {
		const {umbreld, store, homeOf, logs} = await createUmbreld({
			store: {files: {favorites: ['/Home/Documents', '/Home/Photos']}},
		})
		for (const name of ['Documents', 'Dokumente', 'Photos']) await fse.ensureDir(nodePath.join(homeOf('0'), name))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Documents', 'Dokumente', 'Fotos'])
		expect(await store.get('homeFolders')).toStrictEqual({...german, documents: 'Documents'})
		expect(await store.get('files.favorites')).toStrictEqual(['/Home/Documents', '/Home/Fotos'])
		expect(logs.some((message) => message.includes('Keeping') && message.includes('Documents'))).toBe(true)
	})

	test('finishes what a start stopped after renaming left undone', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({store: {files: {favorites: ['/Home/Photos/Holiday']}}})
		for (const name of ['Dokumente', 'Fotos']) await fse.ensureDir(nodePath.join(homeOf('0'), name))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Dokumente', 'Fotos'])
		expect(await store.get('files.favorites')).toStrictEqual(['/Home/Fotos/Holiday'])
		expect(await store.get('homeFolders')).toStrictEqual(german)
	})

	test('records the English names for an English owner and renames nothing', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({ownerLanguage: 'en'})
		for (const name of ['Documents', 'Photos']) await fse.ensureDir(nodePath.join(homeOf('0'), name))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Documents', 'Photos'])
		expect(await store.get('homeFolders')).toStrictEqual(legacyHomeFolderNames)
	})

	test('waits for registration to name an owner’s folders', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({registered: false})
		await fse.ensureDir(nodePath.join(homeOf('0'), 'Documents'))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Documents'])
		expect(await store.get('homeFolders')).toBeUndefined()
	})

	test('moves German members over by their own language and leaves deleted ones alone', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({
			ownerLanguage: 'en',
			members: [
				{id: 'Anna', name: 'Anna', language: 'de', favorites: ['/Users/Anna/Photos']},
				{id: 'Bob', name: 'Bob', language: 'en'},
				{id: 'Carl', name: 'Carl', language: 'de', homeFolders: german},
				{id: 'Dora', deleted: true} as unknown as Member,
			],
			store: {files: {memberShares: [{path: '/Home/Photos', sharedWith: 'all'}]}},
		})
		for (const id of ['Anna', 'Bob']) {
			for (const name of ['Documents', 'Photos']) await fse.ensureDir(nodePath.join(homeOf(id), name))
		}
		await fse.ensureDir(nodePath.join(homeOf('Carl'), 'Photos'))
		await fse.ensureDir(nodePath.join(homeOf('Dora'), 'Photos'))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('Anna'))).toStrictEqual(['Dokumente', 'Fotos'])
		expect(await folders(homeOf('Bob'))).toStrictEqual(['Documents', 'Photos'])
		// Already moved over
		expect(await folders(homeOf('Carl'))).toStrictEqual(['Photos'])
		expect(await folders(homeOf('Dora'))).toStrictEqual(['Photos'])
		const members = await store.get('members')
		expect(members[0]).toMatchObject({favorites: ['/Users/Anna/Fotos'], homeFolders: german})
		expect(members[1].homeFolders).toStrictEqual(legacyHomeFolderNames)
		expect(members[3]).toStrictEqual({id: 'Dora', deleted: true})
		// The owner is English: the owner's share stays
		expect(await store.get('files.memberShares')).toStrictEqual([{path: '/Home/Photos', sharedWith: 'all'}])
		expect(await store.get('homeFolders')).toStrictEqual(legacyHomeFolderNames)
	})

	test('leaves an account with a trash move in progress for the next start', async () => {
		const {umbreld, store, homeOf} = await createUmbreld()
		await fse.outputFile(nodePath.join(homeOf('0'), 'Photos/.abc.umbrel-trash'), 'photo')
		await fse.outputJson(nodePath.join(homeOf('0'), 'Photos/.abc.json.umbrel-trash'), {
			version: 1,
			originalSystemPath: nodePath.join(homeOf('0'), 'Photos/beach.jpg'),
		})
		await fse.ensureDir(nodePath.join(homeOf('0'), 'Documents'))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Documents', 'Photos'])
		expect(await store.get('homeFolders')).toBeUndefined()
	})

	test('keeps a symlinked Documents and makes nothing beside it', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({store: {files: {favorites: ['/Home/Documents/Taxes']}}})
		await fse.ensureDir(nodePath.join(directory, 'elsewhere'))
		await fse.ensureDir(homeOf('0'))
		await fse.symlink(nodePath.join(directory, 'elsewhere'), nodePath.join(homeOf('0'), 'Documents'))
		await fse.outputFile(nodePath.join(homeOf('0'), 'Photos'), 'not a folder')

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Documents', 'Photos'])
		expect(await store.get('homeFolders')).toStrictEqual({...german, documents: 'Documents', photos: 'Photos'})
		expect(await store.get('files.favorites')).toStrictEqual(['/Home/Documents/Taxes'])
	})

	test('makes missing folders without moving any paths into them', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({store: {files: {favorites: ['/Home/Documents']}}})
		await fse.ensureDir(homeOf('0'))

		await migrateHomeFolders(umbreld)

		expect(await folders(homeOf('0'))).toStrictEqual(['Dokumente', 'Fotos'])
		expect(await store.get('homeFolders')).toStrictEqual(german)
		expect(await store.get('files.favorites')).toStrictEqual(['/Home/Documents'])
	})

	test("skips an account whose home can't be read", async () => {
		const {umbreld, store, homeOf} = await createUmbreld()
		await fse.outputFile(homeOf('0'), 'not a folder')

		await migrateHomeFolders(umbreld)

		expect(await store.get('homeFolders')).toBeUndefined()
		expect(await fse.readFile(homeOf('0'), 'utf8')).toBe('not a folder')
	})

	test('stores the role map with umbrel.yaml and keeps the other files pending until they are done', async () => {
		const {umbreld, store, homeOf} = await createUmbreld({store: {files: {favorites: ['/Home/Photos']}}})
		for (const name of ['Documents', 'Photos']) await fse.ensureDir(nodePath.join(homeOf('0'), name))
		const settingsPath = nodePath.join(directory, 'app-data/immich/settings.yml')
		await fse.outputFile(settingsPath, yaml.dump({folderAccess: [{id: 'library', sourcePath: '/Home/Photos'}]}))
		// Photos' database can't be opened this start
		await fse.outputFile(nodePath.join(directory, 'umbrel.db'), 'not a database')

		await migrateHomeFolders(umbreld)

		expect(await store.get('homeFolders')).toStrictEqual(german)
		expect(await store.get('files.favorites')).toStrictEqual(['/Home/Fotos'])
		expect(await store.get('pendingHomeFolderRewrites')).toStrictEqual(ownerRenames)
		expect((yaml.load(await fse.readFile(settingsPath, 'utf8')) as any).folderAccess[0].sourcePath).toBe('/Home/Fotos')

		// The next start finishes them first
		await fse.remove(nodePath.join(directory, 'umbrel.db'))
		await fse.outputJson(nodePath.join(directory, 'trash-meta/a.json'), {path: '/Home/Documents/a'})
		await migrateHomeFolders(umbreld)
		expect(await store.get('pendingHomeFolderRewrites')).toBeUndefined()
		expect(await fse.readJson(nodePath.join(directory, 'trash-meta/a.json'))).toStrictEqual({
			path: '/Home/Dokumente/a',
		})
	})
})
