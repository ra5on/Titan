import fse from 'fs-extra'
import pRetry from 'p-retry'

import {
	OFFICIAL_APP_STORE_REPO,
	TITAN_CATALOG_OVERRIDES,
	TITAN_CATALOG_REPO,
	UMBREL_APP_STORE_REPO,
} from '../../constants.ts'

import type Umbreld from '../../index.ts'
import runEvery from '../utilities/run-every.ts'
import AppRepository from './app-repository.ts'
import {isManifestVersionCompatible} from './manifest-compatibility.ts'
import {filterTitanCatalogApps, titanTemplateProblem} from './titan-catalog-policy.ts'

type RepositoryRegistry = Awaited<ReturnType<AppRepository['readRegistry']>>
type RegistryApp = RepositoryRegistry['apps'][number]

function isOfficialAppRepository(url: string) {
	return /^https:\/\/github\.com\/getumbrel\/umbrel-apps(?:\.git)?\/?$/i.test(url)
}

// Only app-store presentation and install-planning fields cross the API
// boundary. Repository manifests are untrusted extensible YAML, so spreading a
// parsed manifest here would expose arbitrary fields to every member account.
export function sanitizeRegistryApp(app: RegistryApp, umbrelVersion: string) {
	const {
		appStoreId,
		manifestVersion,
		id,
		name,
		tagline,
		icon,
		category,
		version,
		description,
		website,
		developer,
		submitter,
		submission,
		repo,
		support,
		gallery,
		releaseNotes,
		dependencies,
		optimizedForUmbrelHome,
		installSize,
		implements: implements_,
		requiresHttps,
	} = app

	return {
		appStoreId,
		manifestVersion,
		id,
		name,
		tagline,
		icon,
		category,
		version,
		description,
		website,
		developer,
		submitter,
		submission,
		repo,
		support,
		gallery,
		releaseNotes,
		dependencies,
		optimizedForUmbrelHome,
		installSize,
		implements: implements_,
		requiresHttps,
		compatible: isManifestVersionCompatible(manifestVersion, umbrelVersion),
	}
}

export function sanitizeRegistry(registry: RepositoryRegistry[], umbrelVersion: string) {
	return registry.map(({meta, apps}) => ({
		meta: {id: meta.id, name: meta.name},
		apps: apps.map((app) => sanitizeRegistryApp(app, umbrelVersion)),
	}))
}

export default class AppStore {
	#umbreld: Umbreld
	#stopUpdating?: () => void
	logger: Umbreld['logger']
	updateInterval = '5m'
	defaultAppStoreRepo: string
	attemptedInitialAppStoreUpdate = false
	// Titan catalog apps already logged as dropped, so each reason is only logged once
	#droppedTitanApps = new Set<string>()

	constructor(umbreld: Umbreld, {defaultAppStoreRepo}: {defaultAppStoreRepo: string}) {
		this.#umbreld = umbreld
		const {name} = this.constructor
		this.logger = umbreld.logger.createChildLogger(name.toLowerCase())
		this.defaultAppStoreRepo = defaultAppStoreRepo
	}

	async start() {
		this.logger.log('Initialising app store')

		// Set default app repository on first start
		if ((await this.#umbreld.store.get('appRepositories')) === undefined) {
			await this.#umbreld.store.set('appRepositories', [this.defaultAppStoreRepo])
		}

		// Initialise repositories
		this.logger.log(`Initialising default repository...`)
		this.attemptedInitialAppStoreUpdate = false
		try {
			const defaultRepository = await this.getDefaultRepository()
			if (!defaultRepository) throw new Error(`Default repository ${this.defaultAppStoreRepo} not found`)
			await pRetry(
				async () => {
					await defaultRepository.update().finally(() => (this.attemptedInitialAppStoreUpdate = true))
				},
				{
					onFailedAttempt: (error) => {
						this.logger.error(
							`Failed to initialise default repository ${defaultRepository.url}, will retry ${error.retriesLeft} more times.`,
							error,
						)
					},
					retries: 5, // This will do exponential backoff for 1s, 2s, 4s, 8s, 16s
				},
			)
			this.logger.log(`Default repository initialised!`)
		} catch (error) {
			this.logger.error(`Failed to initialise default repository`, error)
		}

		// Kick off update loop
		this.logger.log(`Checking repositories for updates every ${this.updateInterval}`)
		this.#stopUpdating = runEvery(this.updateInterval, () => this.update(), {runInstantly: true})
	}

	async stop() {
		if (this.#stopUpdating) this.#stopUpdating()
	}

	async getRepositories() {
		const repositoryUrls = (await this.#umbreld.store.get('appRepositories')) ?? []
		const urls =
			this.defaultAppStoreRepo === UMBREL_APP_STORE_REPO
				? [
						TITAN_CATALOG_REPO,
						UMBREL_APP_STORE_REPO,
						OFFICIAL_APP_STORE_REPO,
						...repositoryUrls.filter(
							(url) => url !== UMBREL_APP_STORE_REPO && url !== TITAN_CATALOG_REPO && !isOfficialAppRepository(url),
						),
					]
				: repositoryUrls

		return urls.map((url) => new AppRepository(this.#umbreld, url))
	}

	async getDefaultRepository() {
		const repositories = await this.getRepositories()
		return repositories.find((repository) => repository.url === this.defaultAppStoreRepo)
	}

	async update() {
		const repositories = await this.getRepositories()
		if (!repositories) throw new Error('App store not initialised')
		for (const repository of repositories) {
			try {
				await repository.update()
			} catch (error) {
				this.logger.error(`Failed to update ${repository.url}`, error)
			}
		}
	}

	async registry(appIds?: readonly string[]) {
		const repositories = await this.getRepositories()
		if (!repositories) throw new Error('App store not initialised')
		const registryPromises = repositories.map((repository) =>
			repository.readRegistry(appIds).catch((error) => {
				this.logger.error(`Failed to read registry from ${repository.url}`, error)
				return null
			}),
		)
		// Remove failed reads and fix type definition to not be maybe null
		const registry = (await Promise.all(registryPromises)).filter(Boolean) as RepositoryRegistry[]

		const titan = registry.find(({url}) => url === TITAN_CATALOG_REPO)
		const titanPath = repositories.find(({url}) => url === TITAN_CATALOG_REPO)?.path
		if (titan && titanPath) {
			const official = repositories.find(({url}) => url === OFFICIAL_APP_STORE_REPO)
			// A missing clone reads as an empty catalog, which would hide that an app replaces an official one
			const officialKnown =
				!official ||
				(registry.some(({url}) => url === OFFICIAL_APP_STORE_REPO) && (await fse.pathExists(official.path)))
			titan.apps = await filterTitanCatalogApps(titan.apps, {
				otherCatalogIds: new Set(
					registry
						.filter(({url}) => url === UMBREL_APP_STORE_REPO || url === OFFICIAL_APP_STORE_REPO)
						.flatMap(({apps}) => apps.map(({id}) => id)),
				),
				otherCatalogsKnown: officialKnown,
				// The template installs and updates copy, at the path getAppTemplateFilePath gives
				readProblem: (appId) => this.#titanTemplateProblem(appId, titanPath, registry, repositories),
				onDrop: (appId, reason) => {
					const key = `${appId}\0${reason}`
					if (this.#droppedTitanApps.has(key)) return
					this.#droppedTitanApps.add(key)
					this.logger.error(`Ignoring ${appId} from the Titan catalog: it ${reason}`)
				},
			})
		}

		return registry
	}

	// Checks a template of Titan's catalog. An allowed replacement is compared with the official or bundled
	// app of the same ID, as this registry read finds it.
	async #titanTemplateProblem(
		appId: string,
		titanPath: string,
		registry: RepositoryRegistry[],
		repositories: AppRepository[],
	) {
		const original = [OFFICIAL_APP_STORE_REPO, UMBREL_APP_STORE_REPO]
			.map((url) => ({
				read: registry.find((repository) => repository.url === url),
				path: repositories.find((repository) => repository.url === url)?.path,
			}))
			.find(({read}) => read?.apps.some((app) => app.id === appId))
		return titanTemplateProblem({
			directory: `${titanPath}/${appId}`,
			officialDirectory: original?.path && `${original.path}/${appId}`,
			replacesOfficial: TITAN_CATALOG_OVERRIDES.includes(appId),
		})
	}

	// Public app-store data shared with both owner and member dashboards. Keep
	// repository locations and arbitrary manifest extensions out of this DTO.
	async publicRegistry() {
		const registry = await this.registry()
		const bundled = registry.find(({url}) => url === UMBREL_APP_STORE_REPO)
		const official = registry.find(({url}) => url === OFFICIAL_APP_STORE_REPO)
		const titan = registry.find(({url}) => url === TITAN_CATALOG_REPO)
		// One storefront: Titan's catalog first, then the bundled apps, then the official ones
		if (bundled) {
			const apps = new Map<string, (typeof bundled.apps)[number]>()
			for (const source of [titan, bundled, official])
				for (const app of source?.apps ?? []) if (!apps.has(app.id)) apps.set(app.id, app)
			bundled.apps = [...apps.values()].sort((a, b) => a.id.localeCompare(b.id))
		}
		return sanitizeRegistry(
			bundled ? registry.filter(({url}) => url !== OFFICIAL_APP_STORE_REPO && url !== TITAN_CATALOG_REPO) : registry,
			this.#umbreld.version,
		)
	}

	// Resolve duplicate app IDs using repository order. This is the canonical
	// lookup used by installs, updates, and update-availability checks.
	async resolvedApps(appIds?: readonly string[]) {
		const resolvedApps = new Map<string, {app: RegistryApp; repository: RepositoryRegistry}>()
		for (const repository of await this.registry(appIds)) {
			for (const app of repository.apps) {
				if (!resolvedApps.has(app.id)) resolvedApps.set(app.id, {app, repository})
			}
		}
		return resolvedApps
	}

	// Repository URLs are management data and remain owner-only.
	async listRepositories() {
		return (await this.registry())
			.filter(
				({url}) =>
					this.defaultAppStoreRepo !== UMBREL_APP_STORE_REPO ||
					(url !== OFFICIAL_APP_STORE_REPO && url !== TITAN_CATALOG_REPO),
			)
			.map(({url, meta}) => ({url, meta: {id: meta.id, name: meta.name}}))
	}

	async addRepository(url: string) {
		// Check if repo already exists
		const existingRepositories = await this.getRepositories()
		if (
			existingRepositories.some(
				(repo) => repo.url === url || (repo.url === OFFICIAL_APP_STORE_REPO && isOfficialAppRepository(url)),
			)
		) {
			throw new Error(`Repository ${url} already exists`)
		}

		this.logger.log(`Adding new repository: ${url}`)

		// Create repository instance and initialise it
		const repository = new AppRepository(this.#umbreld, url)
		await repository.update()

		// Save the repository URL
		await this.#umbreld.store.getWriteLock(async ({get, set}) => {
			const repositoryUrls = await get('appRepositories')
			repositoryUrls.push(url)
			await set('appRepositories', [...new Set(repositoryUrls)])
		})

		this.logger.log(`Added new repository: ${url}`)
		return true
	}

	async removeRepository(url: string) {
		if (
			this.defaultAppStoreRepo === url ||
			(this.defaultAppStoreRepo === UMBREL_APP_STORE_REPO &&
				(isOfficialAppRepository(url) || url === TITAN_CATALOG_REPO))
		) {
			throw new Error(`Cannot remove default repository`)
		}

		// Check if repo exists
		const existingRepositories = await this.getRepositories()
		if (!existingRepositories.some((existingRepo) => existingRepo.url === url)) {
			throw new Error(`Repository ${url} does not exist`)
		}

		this.logger.log(`Removing repository: ${url}`)

		// Remove the repository URL
		await this.#umbreld.store.getWriteLock(async ({get, set}) => {
			const repositoryUrls = await get('appRepositories')
			const updatedRepositoryUrls = repositoryUrls.filter((repoUrl) => repoUrl !== url)
			await set('appRepositories', updatedRepositoryUrls)
		})

		this.logger.log(`Removed repository: ${url}`)
		return true
	}

	// Throws if the template at templatePath is one of Titan's catalog that may not be installed. Installs and
	// updates check it again right before copying it, in case the catalog changed since it was resolved.
	async assertTemplateAllowed(appId: string, templatePath: string) {
		const repositories = await this.getRepositories()
		const titanPath = repositories.find(({url}) => url === TITAN_CATALOG_REPO)?.path
		if (!titanPath || templatePath !== `${titanPath}/${appId}`) return
		const problem = await this.#titanTemplateProblem(appId, titanPath, await this.registry([appId]), repositories)
		if (problem) throw new Error(`[app-template-not-allowed] ${appId} from the Titan catalog ${problem}`)
	}

	async getAppTemplateFilePath(appId: string) {
		// Throw on invalid appId
		if (!/^[a-zA-Z0-9-_]+$/.test(appId)) throw new Error(`Invalid app ID: ${appId}`)

		const resolvedApp = (await this.resolvedApps()).get(appId)
		if (!resolvedApp) throw new Error(`App with ID ${appId} not found in any repository`)

		const repositories = await this.getRepositories()
		const repoPath = repositories.find((repository) => repository.url === resolvedApp.repository.url)?.path
		if (!repoPath) throw new Error(`Repository path not found for ${resolvedApp.repository.url}`)
		const templatePath = `${repoPath}/${appId}`
		// Checked again as it's handed out, right before installs and updates copy it
		await this.assertTemplateAllowed(appId, templatePath)

		return templatePath
	}
}
