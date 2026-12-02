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

export async function readComposeImagePinningProblem(appDirectory: string) {
	let compose: unknown
	try {
		compose = yaml.load(await fse.readFile(`${appDirectory}/docker-compose.yml`, 'utf8'))
	} catch {
		return 'has no valid docker-compose.yml'
	}
	return composeImagePinningProblem(compose)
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
