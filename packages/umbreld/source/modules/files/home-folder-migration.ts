import {createHash} from 'node:crypto'
import * as fs from 'node:fs/promises'
import nodePath from 'node:path'

import fse from 'fs-extra'
import yaml from 'js-yaml'

import type Umbreld from '../../index.ts'
import {renameDurably} from '../utilities/durable-filesystem.ts'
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

// Titan 0.5 names the home folders on disk in the account's language. This
// moves each account from before over once, on the first start of 0.5 and
// before Files starts: a German account's Documents becomes Dokumente and
// Photos becomes Fotos, and every stored path into them follows. Nothing else
// in Titan follows a rename (its watchers take a move for a deletion and drop
// favorites, shares and grants), so all of it has to be rewritten here.
//
// What is done is decided from the disk each start. An account whose renames
// all succeed has its role map stored together with the rewritten umbrel.yaml
// and a list of the renames still to follow in the other files
// (pendingHomeFolderRewrites), which is cleared once they all have; every start
// first finishes such a list. An account whose rename fails gets its folders
// renamed back and is tried again on the next start. A start stopped between a
// rename and the store write finds the new name on disk and adopts it.

// What becomes of one home folder of an account moving over:
// - rename: the English folder is renamed to its new name
// - adopt: only the new name exists, as a folder (renamed by an interrupted start, or made by the user)
// - create: no entry of either name exists, so the folder is made with its new name
// - keep: the English name stays the role's: the new name is taken by something
//   of the user's own, or the English entry isn't a real folder (a symlink, a file)
export type HomeFolderDecision = 'rename' | 'adopt' | 'create' | 'keep'

// What is in the home under a name: nothing, a real folder, or anything else
// (a symlink, even to a folder, a file, a socket)
export type HomeEntryKind = 'none' | 'directory' | 'other'

export type HomeFolderStep = {role: HomeFolderRole; decision: HomeFolderDecision; from: string; to: string}

export function decideHomeFolder({legacy, target}: {legacy: HomeEntryKind; target: HomeEntryKind}): HomeFolderDecision {
	if (legacy === 'directory') return target === 'none' ? 'rename' : 'keep'
	if (legacy === 'other') return 'keep'
	if (target === 'directory') return 'adopt'
	return target === 'none' ? 'create' : 'keep'
}

// The account's role map once moved over, and what to do on disk to get
// there. `kind` tells what is in the account's home under a name.
export function planHomeFolders(language: string | undefined, kind: (name: string) => HomeEntryKind) {
	const wanted = defaultHomeFolderNames(language)
	const folders: HomeFolders = {...legacyHomeFolderNames}
	const steps: HomeFolderStep[] = []
	for (const role of HOME_FOLDER_ROLES) {
		const from = legacyHomeFolderNames[role]
		const to = wanted[role]
		if (to === from) continue
		const decision = decideHomeFolder({legacy: kind(from), target: kind(to)})
		steps.push({role, decision, from, to})
		if (decision !== 'keep') folders[role] = to
	}
	return {folders, steps}
}

// The renames every stored virtual path into the account's home follows: only
// those of folders that were renamed or adopted. A folder made new has nothing
// pointing into it.
export function homeFolderRenames(userId: string, steps: readonly HomeFolderStep[]): PathRename[] {
	const home = homeRootForUser(userId)
	return steps
		.filter(({decision}) => decision === 'rename' || decision === 'adopt')
		.map(({from, to}) => ({from: `${home}/${from}`, to: `${home}/${to}`}))
}

type Rewrite = (path: string) => string
type Logger = Pick<Umbreld['logger'], 'log' | 'error'>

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

// Write `data` over `path` atomically and durably, keeping its mode and owner
export async function replaceFile(path: string, data: string) {
	const {mode, uid, gid} = await fs.stat(path)
	const temporaryPath = `${path}.${process.pid}.home-folders.tmp`
	try {
		const handle = await fs.open(temporaryPath, 'w', mode & 0o777)
		try {
			await handle.writeFile(data, 'utf8')
			await handle.chmod(mode & 0o777)
			// Only root may give a file away; as anyone else it stays theirs
			await handle.chown(uid, gid).catch((error) => {
				if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
			})
			await handle.sync()
		} finally {
			await handle.close()
		}
		await renameDurably(temporaryPath, path)
	} catch (error) {
		await fse.remove(temporaryPath).catch(() => {})
		throw error
	}
}

// Run `rewrite` on each file, logging and leaving alone one it can't read,
// parse or write: one broken file must not hold up the rest
async function eachFile(paths: string[], logger: Logger | undefined, rewrite: (path: string) => Promise<boolean>) {
	const rewritten: string[] = []
	for (const path of paths) {
		try {
			if (await rewrite(path)) rewritten.push(path)
		} catch (error) {
			logger?.error(`Failed to move the paths in '${path}' over to the renamed home folders`, error)
		}
	}
	return rewritten
}

async function readIfExists(path: string) {
	return fs.readFile(path, 'utf8').catch((error) => {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
		throw error
	})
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
// when the app starts. Returns the ids of the apps whose settings changed.
export async function rewriteAppSettings(dataDirectory: string, renames: readonly PathRename[], logger?: Logger) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const appData = nodePath.join(dataDirectory, 'app-data')
	const paths = (await directoryNames(appData)).map((appId) => nodePath.join(appData, appId, 'settings.yml'))
	const rewritten = await eachFile(paths, logger, async (path) => {
		const raw = await readIfExists(path)
		if (raw === undefined) return false
		const settings = yaml.load(raw) as Record<string, unknown> | undefined
		if (!settings || typeof settings !== 'object') return false
		let changed = false
		for (const mount of records(settings.customMounts)) changed = rewriteField(mount, 'sourcePath', rewrite) || changed
		for (const folder of records(settings.folderAccess))
			changed = rewriteField(folder, 'sourcePath', rewrite) || changed
		if (changed) await replaceFile(path, yaml.dump(settings))
		return changed
	})
	return rewritten.map((path) => nodePath.basename(nodePath.dirname(path)))
}

// Machines' folders shared into the guest and the disk image a machine was
// installed from: machines/<id>/machine.yaml folderShares[].path and
// installSource.imagePath. Hidden directories are machines still being made.
export async function rewriteMachineDefinitions(
	dataDirectory: string,
	renames: readonly PathRename[],
	logger?: Logger,
) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const root = nodePath.join(dataDirectory, 'machines')
	const paths = (await directoryNames(root))
		.filter((id) => !id.startsWith('.'))
		.map((id) => nodePath.join(root, id, 'machine.yaml'))
	const rewritten = await eachFile(paths, logger, async (path) => {
		const raw = await readIfExists(path)
		if (raw === undefined) return false
		const definition = yaml.load(raw) as Record<string, unknown> | undefined
		if (!definition || typeof definition !== 'object') return false
		let changed = false
		for (const share of records(definition.folderShares)) changed = rewriteField(share, 'path', rewrite) || changed
		changed = rewriteField(definition.installSource, 'imagePath', rewrite) || changed
		// As MachineStore writes it
		if (changed) await replaceFile(path, yaml.dump(definition, {noRefs: true, lineWidth: 120}))
		return changed
	})
	return rewritten.map((path) => nodePath.basename(nodePath.dirname(path)))
}

// Where trashed items go back to: {path} in <data>/trash-meta/*.json and
// <data>/members/<id>/trash-meta/*.json. Returns how many changed.
export async function rewriteTrashMeta(dataDirectory: string, renames: readonly PathRename[], logger?: Logger) {
	const rewrite: Rewrite = (path) => rewriteVirtualPath(path, renames)
	const directories = [
		nodePath.join(dataDirectory, 'trash-meta'),
		...(await directoryNames(nodePath.join(dataDirectory, 'members'))).map((id) =>
			nodePath.join(dataDirectory, 'members', id, 'trash-meta'),
		),
	]
	const paths: string[] = []
	for (const directory of directories) {
		const names = await fs.readdir(directory).catch((error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
			throw error
		})
		paths.push(...names.filter((name) => name.endsWith('.json')).map((name) => nodePath.join(directory, name)))
	}
	const rewritten = await eachFile(paths, logger, async (path) => {
		let meta: unknown
		try {
			meta = JSON.parse(await fs.readFile(path, 'utf8'))
		} catch {
			// Unreadable metadata can't be restored from either way
			return false
		}
		if (!rewriteField(meta, 'path', rewrite)) return false
		await replaceFile(path, JSON.stringify(meta))
		return true
	})
	return rewritten.length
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
const TRASH_CLAIM_MANIFEST_SUFFIX = `.json${TRASH_CLAIM_SUFFIX}`

// A claim is made and finished within one trash operation, and Files' startup
// sweep finishes any a stop left behind. One older than this the sweep can't
// finish, and it mustn't hold the rename up for ever.
export const STALE_TRASH_CLAIM_MS = 24 * 60 * 60 * 1000

// Whether a trash operation stopped mid way left a claim on something under
// `systemPath`, or on the folder itself, that Files' startup sweep can still
// finish. Claims are named after the path they were made for, so renaming the
// folder first would lose them: the account waits for the next start instead.
// Claims are kept beside what they claim, so there is no list of them to read
// and the folder is walked, once, for German accounts not moved over yet. A
// claim without a readable manifest, or older than STALE_TRASH_CLAIM_MS, can't
// be finished anyway: it is logged and doesn't block.
export async function hasTrashClaims(systemPath: string, logger?: Logger, now = Date.now()) {
	const pending = async (manifestPath: string) => {
		try {
			const [manifest, stats] = await Promise.all([fse.readJson(manifestPath), fs.stat(manifestPath)])
			const original = (manifest as {originalSystemPath?: unknown})?.originalSystemPath
			const claimsThis =
				typeof original === 'string' && (original === systemPath || original.startsWith(`${systemPath}/`))
			if (!claimsThis) {
				logger?.log(`Ignoring trash claim '${manifestPath}': it isn't for anything in '${systemPath}'`)
				return false
			}
			if (now - stats.mtimeMs > STALE_TRASH_CLAIM_MS) {
				logger?.log(`Ignoring stale trash claim '${manifestPath}'`)
				return false
			}
			return true
		} catch (error) {
			logger?.log(`Ignoring unreadable trash claim '${manifestPath}': ${error}`)
			return false
		}
	}
	const claimId = createHash('sha256').update(systemPath).digest('hex').slice(0, 32)
	if (await pending(nodePath.join(nodePath.dirname(systemPath), `.${claimId}${TRASH_CLAIM_MANIFEST_SUFFIX}`))) {
		return true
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
			if (entry.isDirectory()) directories.push(nodePath.join(directory, entry.name))
			else if (entry.isFile() && entry.name.endsWith(TRASH_CLAIM_MANIFEST_SUFFIX)) {
				// Leaving the loop closes the directory
				if (await pending(nodePath.join(directory, entry.name))) return true
			}
		}
	}
	return false
}

// Follow `renames` in the files outside umbrel.yaml. Each file that can't be
// rewritten is logged and left alone. Throws when Photos' database can't be,
// so the renames stay pending for the next start.
async function rewriteFiles(umbreld: Umbreld, renames: readonly PathRename[], logger: Logger) {
	const apps = await rewriteAppSettings(umbreld.dataDirectory, renames, logger)
	const machines = await rewriteMachineDefinitions(umbreld.dataDirectory, renames, logger)
	const trashed = await rewriteTrashMeta(umbreld.dataDirectory, renames, logger)
	const sources = await rewriteUmbrelDatabase(umbreld.dataDirectory, renames)
	logger.log(
		`Moved paths over to the renamed home folders: ${apps.length} apps, ${machines.length} machines, ${trashed} trashed items, ${sources} Photos sources`,
	)
}

// Finish renames umbrel.yaml has already followed but other files may not have
export async function finishPendingHomeFolderRewrites(umbreld: Umbreld, logger: Logger) {
	const pending = (await umbreld.store.get('pendingHomeFolderRewrites')) ?? []
	if (pending.length === 0) return
	await rewriteFiles(umbreld, pending, logger)
	await umbreld.store.update((store) => {
		// Only what was finished here: a list grown meanwhile keeps the rest
		const remaining = (store.pendingHomeFolderRewrites ?? []).filter(
			(rename) => !pending.some(({from, to}) => from === rename.from && to === rename.to),
		)
		if (remaining.length > 0) store.pendingHomeFolderRewrites = remaining
		else delete store.pendingHomeFolderRewrites
	})
}

type Account = {userId: string; language: string | undefined; storedFolders: unknown}

// What is in `home` under each name, by lstat, so a symlink is never taken for a folder
async function homeEntries(home: string) {
	try {
		const entries = await fs.readdir(home, {withFileTypes: true})
		return new Map(entries.map((entry) => [entry.name, entry.isDirectory() ? 'directory' : 'other'] as const))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, HomeEntryKind>()
		throw error
	}
}

// Move one account over on disk. Returns its role map and the renames stored
// paths follow, or undefined when the account waits for the next start. A
// rename that fails has the account's earlier renames undone.
async function moveAccount(umbreld: Umbreld, {userId, language}: Account, logger: Logger) {
	const home = umbreld.files.homeSystemDirectory(userId)
	let entries: Map<string, HomeEntryKind>
	try {
		entries = await homeEntries(home)
	} catch (error) {
		logger.error(`Not renaming the home folders of '${userId}': their home can't be read`, error)
		return undefined
	}
	const {folders, steps} = planHomeFolders(language, (name) => entries.get(name) ?? 'none')

	for (const step of steps.filter(({decision}) => decision === 'rename')) {
		if (await hasTrashClaims(nodePath.join(home, step.from), logger)) {
			logger.log(`Not renaming the home folders of '${userId}' yet: something in them is on its way to the trash`)
			return undefined
		}
	}

	const renamed: HomeFolderStep[] = []
	for (const step of steps) {
		const from = nodePath.join(home, step.from)
		const to = nodePath.join(home, step.to)
		if (step.decision === 'keep') {
			logger.log(`Keeping '${from}' for '${userId}': '${step.to}' is taken or '${step.from}' isn't a real folder`)
		}
		if (step.decision !== 'rename') continue
		try {
			await fs.rename(from, to)
			renamed.push(step)
			logger.log(`Renamed '${from}' to '${to}'`)
		} catch (error) {
			logger.error(`Failed to rename '${from}' to '${to}', the account waits for the next start`, error)
			for (let index = renamed.length - 1; index >= 0; index--) {
				const back = {from: nodePath.join(home, renamed[index].to), to: nodePath.join(home, renamed[index].from)}
				try {
					await fs.rename(back.from, back.to)
					logger.log(`Renamed '${back.from}' back to '${back.to}'`)
				} catch (undoError) {
					// That one and those renamed before it stay renamed, so they are the
					// folders for their roles now, as are adopted ones. The rest keep
					// their English names.
					logger.error(`Failed to rename '${back.from}' back`, undoError)
					const stayed = [...renamed.slice(0, index + 1), ...steps.filter(({decision}) => decision === 'adopt')]
					const kept: HomeFolders = {...legacyHomeFolderNames}
					for (const step of stayed) kept[step.role] = step.to
					return {userId, folders: kept, renames: homeFolderRenames(userId, stayed)}
				}
			}
			return undefined
		}
	}

	for (const step of steps.filter(({decision}) => decision === 'create')) {
		const to = nodePath.join(home, step.to)
		try {
			await fse.ensureDir(to)
			await umbreld.files.chownSystemPath(to).catch(() => {})
		} catch (error) {
			// Files makes it when it is first needed
			logger.error(`Failed to make '${to}'`, error)
		}
	}
	return {userId, folders, renames: homeFolderRenames(userId, steps)}
}

// The migration step (see startup-migrations): moves every account without a
// role map over, the owner once registered and every member not deleted
export async function migrateHomeFolders(umbreld: Umbreld) {
	const logger = umbreld.logger.createChildLogger('home-folders')
	// What an earlier start left to follow, before anything else
	await finishPendingHomeFolderRewrites(umbreld, logger).catch((error) =>
		logger.error('Failed to move paths over to the renamed home folders, trying again on the next start', error),
	)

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

	const moved: {userId: string; folders: HomeFolders; renames: PathRename[]}[] = []
	for (const account of accounts) {
		if (isHomeFolders(account.storedFolders)) continue
		const result = await moveAccount(umbreld, account, logger)
		if (result) moved.push(result)
	}
	if (moved.length === 0) return
	const renames = moved.flatMap(({renames}) => renames)

	// The role maps go with the rewritten paths in one write, so whatever starts
	// next finds the folders where the store says they are. Members are matched
	// by id, so a member deleted in the meantime stays deleted.
	await umbreld.store.update((store) => {
		rewriteStorePaths(store as Record<string, any>, renames)
		for (const {userId, folders} of moved) {
			if (userId === OWNER_USER_ID) {
				store.homeFolders = folders
				continue
			}
			const member = store.members?.find((record) => record.id === userId && !('deleted' in record))
			if (member && !('deleted' in member)) member.homeFolders = folders
		}
		if (renames.length > 0) store.pendingHomeFolderRewrites = [...(store.pendingHomeFolderRewrites ?? []), ...renames]
	})
	await finishPendingHomeFolderRewrites(umbreld, logger).catch((error) =>
		logger.error('Failed to move paths over to the renamed home folders, trying again on the next start', error),
	)
}
