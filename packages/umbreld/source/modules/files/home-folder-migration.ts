import {createHash} from 'node:crypto'
import * as fs from 'node:fs/promises'
import nodePath from 'node:path'

import fse from 'fs-extra'
import yaml from 'js-yaml'

import type Umbreld from '../../index.ts'
import {writeFileDurably} from '../utilities/durable-filesystem.ts'
import {OWNER_USER_ID} from '../user/constants.ts'
import {
	HOME_FOLDER_ROLES,
	type HomeFolderRole,
	type HomeFolders,
	type PathRename,
	defaultHomeFolderNames,
	homeRootForUser,
	isHomeFolders,
	legacyHomeFolderNames,
	rewriteVirtualPath,
} from './home-folder-names.ts'

// Titan 0.4.1 names the home folders on disk in the account's language. This
// moves each account from before over once, on the first start of 0.4.1 and
// before Files starts: a German account's Documents becomes Dokumente and
// Photos becomes Fotos, and every stored path into them follows. Nothing else
// in Titan follows a rename (its watchers take a move for a deletion and drop
// favorites, shares and grants), so all of it has to be rewritten here.
//
// What is done is decided from the disk each start, and an account counts as
// moved over only once its role map is stored, after everything succeeded. A
// start stopped half way therefore finishes the job on the next start: a
// folder already renamed is adopted and the (idempotent) rewrites run again.

// What becomes of one home folder of an account moving over:
// - rename: the English folder is renamed to its new name
// - adopt: only the new name exists (renamed by an interrupted start, or made by the user)
// - create: neither exists, so the folder is made with its new name
// - conflict: both exist, the new name is the user's own folder, so the English one stays
export type HomeFolderDecision = 'rename' | 'adopt' | 'create' | 'conflict'

export type HomeFolderStep = {role: HomeFolderRole; decision: HomeFolderDecision; from: string; to: string}

export function decideHomeFolder({
	legacyExists,
	targetExists,
}: {
	legacyExists: boolean
	targetExists: boolean
}): HomeFolderDecision {
	if (legacyExists) return targetExists ? 'conflict' : 'rename'
	return targetExists ? 'adopt' : 'create'
}

// The account's role map once moved over, and what to do on disk to get
// there. `exists` tells whether a folder of that name is in the account's home.
export function planHomeFolders(language: string | undefined, exists: (name: string) => boolean) {
	const wanted = defaultHomeFolderNames(language)
	const folders: HomeFolders = {...legacyHomeFolderNames}
	const steps: HomeFolderStep[] = []
	for (const role of HOME_FOLDER_ROLES) {
		const from = legacyHomeFolderNames[role]
		const to = wanted[role]
		if (to === from) continue
		const decision = decideHomeFolder({legacyExists: exists(from), targetExists: exists(to)})
		steps.push({role, decision, from, to})
		if (decision !== 'conflict') folders[role] = to
	}
	return {folders, steps}
}

// The renames every stored virtual path into the account's home follows
export function homeFolderRenames(userId: string, steps: readonly HomeFolderStep[]): PathRename[] {
	const home = homeRootForUser(userId)
	return steps
		.filter(({decision}) => decision !== 'conflict')
		.map(({from, to}) => ({from: `${home}/${from}`, to: `${home}/${to}`}))
}

type Rewrite = (path: string) => string

function rewriteList(list: unknown, rewrite: Rewrite) {
	if (!Array.isArray(list)) return {value: list, changed: false}
	let changed = false
	const value = list.map((path) => {
		if (typeof path !== 'string') return path
		const rewritten = rewrite(path)
		if (rewritten !== path) changed = true
		return rewritten
	})
	return {value, changed}
}

// Rewrite `record[key]` in place when it is a path
function rewriteField(record: unknown, key: string, rewrite: Rewrite) {
	if (!record || typeof record !== 'object') return false
	const object = record as Record<string, unknown>
	const path = object[key]
	if (typeof path !== 'string') return false
	const rewritten = rewrite(path)
	if (rewritten === path) return false
	object[key] = rewritten
	return true
}

function rewriteListField(record: unknown, key: string, rewrite: Rewrite) {
	if (!record || typeof record !== 'object') return false
	const object = record as Record<string, unknown>
	const {value, changed} = rewriteList(object[key], rewrite)
	if (changed) object[key] = value
	return changed
}

function records(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

// Rewrite, in place, every virtual path umbrel.yaml keeps: favorites (owner
// and members), Samba shares (their names stay), shares with members, Cloud
// sync destinations, paths left out of backups and the folders MCP agents may
// use. Returns whether anything changed.
export function rewriteStorePaths(store: Record<string, any>, renames: readonly PathRename[]) {
	if (renames.length === 0) return false
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	let changed = false
	const files = store.files
	changed = rewriteListField(files, 'favorites', rewrite) || changed
	for (const member of records(store.members)) changed = rewriteListField(member, 'favorites', rewrite) || changed
	for (const share of records(files?.shares)) changed = rewriteField(share, 'path', rewrite) || changed
	for (const share of records(files?.memberShares)) changed = rewriteField(share, 'path', rewrite) || changed
	for (const sync of records(files?.cloud?.syncs)) {
		changed = rewriteField((sync as {destination?: unknown})?.destination, 'path', rewrite) || changed
	}
	changed = rewriteListField(store.backups, 'ignore', rewrite) || changed
	changed = rewriteListField(store.mcp?.permissions, 'files', rewrite) || changed
	return changed
}

// Write `data` over `path` atomically and durably, keeping its mode
async function replaceFile(path: string, data: string) {
	const {mode} = await fs.stat(path)
	await writeFileDurably(path, `${path}.${process.pid}.home-folders.tmp`, data, mode & 0o777)
}

async function directoryNames(path: string) {
	const entries = await fs.readdir(path, {withFileTypes: true}).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
		throw error
	})
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

// Apps' folder settings: app-data/<app>/settings.yml customMounts[] and
// folderAccess[] sourcePath. The Compose override made from them is made anew
// when the app starts.
export async function rewriteAppSettings(dataDirectory: string, renames: readonly PathRename[]) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const appData = nodePath.join(dataDirectory, 'app-data')
	const rewritten: string[] = []
	for (const appId of await directoryNames(appData)) {
		const path = nodePath.join(appData, appId, 'settings.yml')
		const raw = await fs.readFile(path, 'utf8').catch((error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
			throw error
		})
		if (raw === undefined) continue
		const settings = yaml.load(raw) as Record<string, unknown> | undefined
		if (!settings || typeof settings !== 'object') continue
		let changed = false
		for (const mount of records(settings.customMounts)) changed = rewriteField(mount, 'sourcePath', rewrite) || changed
		for (const folder of records(settings.folderAccess))
			changed = rewriteField(folder, 'sourcePath', rewrite) || changed
		if (!changed) continue
		await replaceFile(path, yaml.dump(settings))
		rewritten.push(appId)
	}
	return rewritten
}

// Machines' folders shared into the guest and the disk image a machine was
// installed from: machines/<id>/machine.yaml folderShares[].path and
// installSource.imagePath. Hidden directories are machines still being made.
export async function rewriteMachineDefinitions(dataDirectory: string, renames: readonly PathRename[]) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const root = nodePath.join(dataDirectory, 'machines')
	const rewritten: string[] = []
	for (const id of await directoryNames(root)) {
		if (id.startsWith('.')) continue
		const path = nodePath.join(root, id, 'machine.yaml')
		const raw = await fs.readFile(path, 'utf8').catch((error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
			throw error
		})
		if (raw === undefined) continue
		const definition = yaml.load(raw) as Record<string, unknown> | undefined
		if (!definition || typeof definition !== 'object') continue
		let changed = false
		for (const share of records(definition.folderShares)) changed = rewriteField(share, 'path', rewrite) || changed
		changed = rewriteField(definition.installSource, 'imagePath', rewrite) || changed
		if (!changed) continue
		// As MachineStore writes it
		await replaceFile(path, yaml.dump(definition, {noRefs: true, lineWidth: 120}))
		rewritten.push(id)
	}
	return rewritten
}

// Where trashed items go back to: {path} in <data>/trash-meta/*.json and
// <data>/members/<id>/trash-meta/*.json
export async function rewriteTrashMeta(dataDirectory: string, renames: readonly PathRename[]) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const directories = [
		nodePath.join(dataDirectory, 'trash-meta'),
		...(await directoryNames(nodePath.join(dataDirectory, 'members'))).map((id) =>
			nodePath.join(dataDirectory, 'members', id, 'trash-meta'),
		),
	]
	let count = 0
	for (const directory of directories) {
		const names = await fs.readdir(directory).catch((error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
			throw error
		})
		for (const name of names) {
			if (!name.endsWith('.json')) continue
			const path = nodePath.join(directory, name)
			let meta: unknown
			try {
				meta = JSON.parse(await fs.readFile(path, 'utf8'))
			} catch {
				// Unreadable metadata can't be restored from either way
				continue
			}
			if (!rewriteField(meta, 'path', rewrite)) continue
			await replaceFile(path, JSON.stringify(meta))
			count++
		}
	}
	return count
}

// The part of a better-sqlite3 database this needs, so tests can pass a fake
export type ScopePathsDatabase = {
	exec(sql: string): unknown
	prepare(sql: string): {all(...parameters: unknown[]): unknown[]; run(...parameters: unknown[]): unknown}
}

export const PHOTOS_SOURCES_TABLE_SQL =
	"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'photos_sources'"
export const SELECT_SCOPE_PATHS_SQL =
	'SELECT id, account_id, scope_paths FROM photos_sources WHERE scope_paths IS NOT NULL'
export const UPDATE_SCOPE_PATHS_SQL = 'UPDATE photos_sources SET scope_paths = ? WHERE id = ? AND account_id = ?'

// A source's scope_paths (a JSON array of virtual paths) with the renames
// applied, or undefined when nothing in it changes
export function rewriteScopePathsJson(json: string, renames: readonly PathRename[]) {
	let paths: unknown
	try {
		paths = JSON.parse(json)
	} catch {
		return undefined
	}
	const {value, changed} = rewriteList(paths, (path) => rewriteVirtualPath(path, renames))
	return changed ? JSON.stringify(value) : undefined
}

// Photos' sources keep the folders they show (or leave out) in
// umbrel.db's photos_sources.scope_paths. Rewritten in one transaction.
export function rewritePhotosScopePaths(database: ScopePathsDatabase, renames: readonly PathRename[]) {
	if (database.prepare(PHOTOS_SOURCES_TABLE_SQL).all().length === 0) return 0
	database.exec('BEGIN IMMEDIATE')
	try {
		let count = 0
		const rows = database.prepare(SELECT_SCOPE_PATHS_SQL).all() as {
			id: string
			account_id: string
			scope_paths: string
		}[]
		const update = database.prepare(UPDATE_SCOPE_PATHS_SQL)
		for (const row of rows) {
			const scopePaths = rewriteScopePathsJson(row.scope_paths, renames)
			if (scopePaths === undefined) continue
			update.run(scopePaths, row.id, row.account_id)
			count++
		}
		database.exec('COMMIT')
		return count
	} catch (error) {
		database.exec('ROLLBACK')
		throw error
	}
}

async function rewriteUmbrelDatabase(dataDirectory: string, renames: readonly PathRename[]) {
	const path = nodePath.join(dataDirectory, 'umbrel.db')
	if (!(await fse.pathExists(path))) return 0
	// Loaded here so that loading this module doesn't need the native binding
	const {default: BetterSqlite3} = await import('better-sqlite3')
	const database = new BetterSqlite3(path, {fileMustExist: true, timeout: 5000})
	try {
		return rewritePhotosScopePaths(database, renames)
	} finally {
		database.close()
	}
}

const TRASH_CLAIM_SUFFIX = '.umbrel-trash'

// Whether anything under `systemPath`, or a claim on the folder itself beside
// it, is mid way into the trash. Those claims are named after their path, so
// renaming the folder would lose them: the account waits until the next start,
// after Files' startup sweep has finished them.
export async function hasTrashClaims(systemPath: string) {
	const claimId = createHash('sha256').update(systemPath).digest('hex').slice(0, 32)
	const parent = nodePath.dirname(systemPath)
	for (const name of [`.${claimId}${TRASH_CLAIM_SUFFIX}`, `.${claimId}.json${TRASH_CLAIM_SUFFIX}`]) {
		if (await fse.pathExists(nodePath.join(parent, name))) return true
	}
	const directories = [systemPath]
	while (directories.length > 0) {
		const directory = directories.pop()!
		let handle
		try {
			handle = await fs.opendir(directory)
		} catch {
			continue
		}
		for await (const entry of handle) {
			if (entry.name.endsWith(TRASH_CLAIM_SUFFIX)) return true
			if (entry.isDirectory()) directories.push(nodePath.join(directory, entry.name))
		}
	}
	return false
}

type Account = {userId: string; language: string | undefined; storedFolders: unknown}

// The migration step (see startup-migrations): moves every account without a
// role map over, the owner once registered and every member not deleted
export async function migrateHomeFolders(umbreld: Umbreld) {
	const logger = umbreld.logger.createChildLogger('home-folders')
	const accounts: Account[] = []
	// An owner not registered yet has its folders named at registration
	if (await umbreld.user.exists()) {
		accounts.push({
			userId: OWNER_USER_ID,
			language: await umbreld.user.getAccountLanguage(OWNER_USER_ID),
			storedFolders: await umbreld.user.getAccountHomeFolders(OWNER_USER_ID),
		})
	}
	for (const member of await umbreld.user.listMembers()) {
		accounts.push({userId: member.id, language: member.language, storedFolders: member.homeFolders})
	}

	const renames: PathRename[] = []
	const moved: {userId: string; folders: HomeFolders}[] = []
	for (const {userId, language, storedFolders} of accounts) {
		if (isHomeFolders(storedFolders)) continue
		const home = umbreld.files.homeSystemDirectory(userId)
		try {
			const entries = await fs.readdir(home, {withFileTypes: true}).catch(() => [])
			const directories = new Set(entries.filter((entry) => entry.isDirectory()).map(({name}) => name))
			const names = new Set(entries.map(({name}) => name))
			const legacyNames = new Set(Object.values(legacyHomeFolderNames))
			// Only a folder is renamed, and nothing at all is replaced
			const exists = (name: string) => (legacyNames.has(name) ? directories.has(name) : names.has(name))
			const {folders, steps} = planHomeFolders(language, exists)
			const renamed = steps.filter(({decision}) => decision === 'rename')
			let claimed = false
			for (const {from} of renamed) claimed = claimed || (await hasTrashClaims(nodePath.join(home, from)))
			if (claimed) {
				logger.log(`Not renaming the home folders of '${userId}' yet: something in them is on its way to the trash`)
				continue
			}
			for (const step of steps) {
				const from = nodePath.join(home, step.from)
				const to = nodePath.join(home, step.to)
				if (step.decision === 'rename') {
					await fs.rename(from, to)
					logger.log(`Renamed '${from}' to '${to}'`)
				} else if (step.decision === 'create') {
					await fse.ensureDir(to)
					await umbreld.files.chownSystemPath(to).catch(() => {})
				} else if (step.decision === 'conflict') {
					logger.log(`Keeping '${from}' for '${userId}': '${step.to}' already is a folder of their own`)
				}
				if (step.decision !== 'conflict') renames.push(...homeFolderRenames(userId, [step]))
			}
			moved.push({userId, folders})
		} catch (error) {
			// What was renamed is still rewritten below. The account is moved over
			// on the next start, which adopts those folders.
			logger.error(`Failed to rename the home folders of '${userId}'`, error)
		}
	}

	if (renames.length > 0) {
		await umbreld.store.update((store) => {
			rewriteStorePaths(store as Record<string, any>, renames)
		})
		const apps = await rewriteAppSettings(umbreld.dataDirectory, renames)
		const machines = await rewriteMachineDefinitions(umbreld.dataDirectory, renames)
		const trashed = await rewriteTrashMeta(umbreld.dataDirectory, renames)
		const sources = await rewriteUmbrelDatabase(umbreld.dataDirectory, renames)
		logger.log(
			`Moved paths over to the renamed home folders: ${apps.length} apps, ${machines.length} machines, ${trashed} trashed items, ${sources} Photos sources`,
		)
	}

	// Only now is an account moved over. Members are matched by id, so a member
	// deleted in the meantime stays deleted.
	if (moved.length === 0) return
	await umbreld.store.update((store) => {
		for (const {userId, folders} of moved) {
			if (userId === OWNER_USER_ID) {
				store.homeFolders = folders
				continue
			}
			const member = store.members?.find((record) => record.id === userId && !('deleted' in record))
			if (member && !('deleted' in member)) member.homeFolders = folders
		}
	})
}
