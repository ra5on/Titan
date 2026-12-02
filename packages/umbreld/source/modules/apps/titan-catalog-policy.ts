import {isDeepStrictEqual} from 'node:util'

import fse from 'fs-extra'
import yaml from 'js-yaml'

import {TITAN_CATALOG_OVERRIDES} from '../../constants.ts'

// An image reference pinned by its digest, like docker.io/library/nginx:1.27@sha256:<hex>. No compose
// interpolation, so nothing outside the file can change which image runs.
const PINNED_IMAGE = /^[^\s$]+@sha256:[0-9a-f]{64}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// Why an app's compose file from Titan's catalog can't be installed, or undefined if every image it runs is
// pinned by digest. app_proxy without an image is fine: umbreld implements it and drops the service.
export function composeImagePinningProblem(compose: unknown): string | undefined {
	if (!isRecord(compose)) return 'has no valid docker-compose.yml'
	if (compose.include !== undefined) return 'includes other compose files'
	const {services} = compose
	if (!isRecord(services) || Object.keys(services).length === 0) return 'has no services'
	for (const [name, service] of Object.entries(services)) {
		if (!isRecord(service)) return `has an invalid service ${name}`
		if (service.extends !== undefined) return `extends another service in ${name}`
		if (service.build !== undefined) return `builds an image in ${name}`
		if (name === 'app_proxy' && service.image === undefined) continue
		if (typeof service.image !== 'string' || !PINNED_IMAGE.test(service.image)) {
			return `runs an image that isn't pinned by digest in ${name}`
		}
	}
	return undefined
}

// Compose options that reach past the app's own container and data
const HOST_NAMESPACES = ['network_mode', 'pid', 'ipc', 'uts', 'userns_mode'] as const
const PRIVILEGED_OPTIONS = [
	'cap_add',
	'devices',
	'security_opt',
	'sysctls',
	'volumes_from',
	'configs',
	'secrets',
] as const

// A mount source an app of its own may use: its data directory, or none (an anonymous volume)
function isAppDataSource(source: unknown) {
	if (source === undefined) return true
	if (typeof source !== 'string') return false
	return /^\$\{APP_DATA_DIR\}(\/|$)/.test(source) && !source.split('/').includes('..')
}

function volumeSource(volume: unknown): {source?: unknown; valid: boolean} {
	if (typeof volume === 'string') {
		const parts = volume.split(':')
		return parts.length === 1 ? {valid: true} : {source: parts[0], valid: true}
	}
	if (isRecord(volume)) {
		return {
			source: volume.source,
			valid: volume.type === undefined || volume.type === 'bind' || volume.type === 'tmpfs',
		}
	}
	return {valid: false}
}

// Why the compose file of an app that only Titan's catalog has would reach past the app's container and data
export function composeIsolationProblem(compose: unknown): string | undefined {
	if (!isRecord(compose) || !isRecord(compose.services)) return 'has no valid docker-compose.yml'
	// Top-level configs and secrets can name files on the host
	if (compose.configs !== undefined || compose.secrets !== undefined) return 'reads files from the host'
	for (const [name, service] of Object.entries(compose.services)) {
		if (!isRecord(service)) return `has an invalid service ${name}`
		if (service.privileged) return `runs ${name} privileged`
		for (const option of HOST_NAMESPACES) {
			if (typeof service[option] === 'string' && service[option] === 'host')
				return `shares the host's ${option} in ${name}`
		}
		for (const option of PRIVILEGED_OPTIONS) {
			if (service[option] !== undefined) return `uses ${option} in ${name}`
		}
		// An env_file is read on the host, so it has to be one of the template's own files
		for (const file of [service.env_file ?? []].flat()) {
			const path = isRecord(file) ? file.path : file
			if (typeof path !== 'string' || path.startsWith('/') || path.includes('$') || path.split('/').includes('..')) {
				return `reads an environment file outside the app in ${name}`
			}
		}
		for (const volume of [service.volumes ?? []].flat()) {
			const {source, valid} = volumeSource(volume)
			if (!valid || !isAppDataSource(source)) return `mounts something outside its data in ${name}`
		}
	}
	return undefined
}

async function readYamlFile(path: string) {
	return yaml.load(await fse.readFile(path, 'utf8'))
}

// The files of a template, relative to it, and whether it has a symbolic link anywhere. .gitkeep files only
// keep empty directories in git, and are removed when a catalog is cloned.
async function readTemplate(directory: string) {
	const files: string[] = []
	let symlink = false
	const walk = async (relative: string) => {
		for (const entry of await fse.readdir(`${directory}/${relative}`, {withFileTypes: true})) {
			const path = relative ? `${relative}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) symlink = true
			else if (entry.isDirectory()) await walk(path)
			else if (entry.name !== '.gitkeep') files.push(path)
		}
	}
	await walk('')
	return {files: files.sort(), symlink}
}

const isEmpty = (value: unknown) =>
	value === undefined ||
	value === null ||
	(Array.isArray(value) && value.length === 0) ||
	(isRecord(value) && Object.keys(value).length === 0)

// What an app's manifest has to keep from the official app it replaces
const OVERRIDE_MANIFEST_FIELDS = ['dependencies', 'permissions', 'implements', 'port', 'path', 'manifestVersion']

function withoutImages(compose: unknown) {
	const copy = structuredClone(compose) as {services?: Record<string, Record<string, unknown>>}
	for (const service of Object.values(copy?.services ?? {})) if (isRecord(service)) delete service.image
	return copy
}

const deepEqual = (a: unknown, b: unknown) => isDeepStrictEqual(a, b)

// Why a template from Titan's catalog can't be installed, or undefined if it can. Installing copies the whole
// template and runs its hooks and exports.sh as root, so:
// - an app only Titan's catalog has may not bring hooks, exports.sh, compose templates or symbolic links,
//   may only run pinned images confined to their own data, and may not ask for dependencies, permissions or
//   to implement other apps;
// - an allowed replacement of an official app has to be the official template with only its images, and
//   descriptive manifest fields, changed. Without the official template to compare with, it can't be used.
export async function titanTemplateProblem({
	directory,
	officialDirectory,
	replacesOfficial,
}: {
	directory: string
	officialDirectory?: string
	replacesOfficial: boolean
}): Promise<string | undefined> {
	let template
	let compose
	let manifest
	try {
		template = await readTemplate(directory)
		compose = await readYamlFile(`${directory}/docker-compose.yml`)
		manifest = await readYamlFile(`${directory}/umbrel-app.yml`)
	} catch {
		return 'has no valid docker-compose.yml or umbrel-app.yml'
	}
	if (template.symlink) return 'contains a symbolic link'
	const pinning = composeImagePinningProblem(compose)
	if (pinning) return pinning
	if (!isRecord(manifest)) return 'has no valid umbrel-app.yml'

	if (replacesOfficial) {
		if (!officialDirectory) return "can't be compared with the official app yet"
		let official
		let officialCompose
		let officialManifest
		try {
			official = await readTemplate(officialDirectory)
			officialCompose = await readYamlFile(`${officialDirectory}/docker-compose.yml`)
			officialManifest = await readYamlFile(`${officialDirectory}/umbrel-app.yml`)
		} catch {
			return "can't be compared with the official app yet"
		}
		if (official.symlink || !isRecord(officialManifest)) return "can't be compared with the official app yet"
		if (!deepEqual(template.files, official.files)) return 'has other files than the official app'
		for (const file of template.files) {
			if (file === 'docker-compose.yml' || file === 'umbrel-app.yml') continue
			const [ours, theirs] = await Promise.all([
				fse.readFile(`${directory}/${file}`),
				fse.readFile(`${officialDirectory}/${file}`),
			])
			if (!ours.equals(theirs)) return `changes ${file} of the official app`
		}
		if (!deepEqual(withoutImages(compose), withoutImages(officialCompose))) {
			return 'changes more than the images of the official app'
		}
		for (const field of OVERRIDE_MANIFEST_FIELDS) {
			if (!deepEqual(manifest[field], officialManifest[field])) return `changes ${field} of the official app`
		}
		return undefined
	}

	if (template.files.some((file) => file === 'hooks' || file.startsWith('hooks/'))) return 'brings hooks'
	if (template.files.some((file) => file.split('/').at(-1) === 'exports.sh')) return 'brings exports.sh'
	if (template.files.some((file) => file.endsWith('.template'))) return 'brings a template file'
	const isolation = composeIsolationProblem(compose)
	if (isolation) return isolation
	for (const field of ['dependencies', 'implements', 'permissions']) {
		if (!isEmpty(manifest[field])) return `asks for ${field}`
	}
	return undefined
}

// The apps from Titan's catalog that may be offered and installed. Titan's catalog is loaded without a
// signature, so:
// - an app with the ID of an official or bundled app is only used if the ID is in the overrides, otherwise
//   the official or bundled app stays. While the official catalog hasn't been read, its IDs aren't known,
//   so only the overrides are used then.
// - every image an app runs has to be pinned by digest.
export async function filterTitanCatalogApps<App extends {id: string}>(
	apps: readonly App[],
	{
		otherCatalogIds,
		otherCatalogsKnown,
		readProblem,
		overrides = TITAN_CATALOG_OVERRIDES,
		onDrop,
	}: {
		// The IDs in the official and bundled catalogs
		otherCatalogIds: ReadonlySet<string>
		// Whether otherCatalogIds is complete
		otherCatalogsKnown: boolean
		// Why the app's compose file can't be installed, if it can't
		readProblem: (appId: string) => Promise<string | undefined>
		overrides?: readonly string[]
		onDrop: (appId: string, reason: string) => void
	},
) {
	const allowed = await Promise.all(
		apps.map(async (app) => {
			// Like getAppTemplateFilePath, which installs it from the directory named by its ID
			if (!/^[a-zA-Z0-9-_]+$/.test(app.id)) {
				onDrop(app.id, 'has an invalid ID')
				return false
			}
			if (!overrides.includes(app.id)) {
				if (otherCatalogIds.has(app.id)) {
					onDrop(app.id, 'replaces an official app without being allowed to')
					return false
				}
				if (!otherCatalogsKnown) {
					onDrop(app.id, "can't be checked against the official catalog yet")
					return false
				}
			}
			const problem = await readProblem(app.id)
			if (problem) {
				onDrop(app.id, problem)
				return false
			}
			return true
		}),
	)
	return apps.filter((_, index) => allowed[index])
}
