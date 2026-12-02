import {randomUUID} from 'node:crypto'
import {join} from 'node:path'

import {$} from 'execa'
import fse from 'fs-extra'
import PQueue from 'p-queue'
import pRetry from 'p-retry'

import type Umbreld from '../../index.ts'
import type {StorageDevice} from './internal-storage.ts'

export type DataPool = {id: string; name: string; devices: [string, string]}

export const dataPoolMountPrefix = 'titan-raid-'
export const dataPoolPathPattern = /^\/External\/(titan-raid-([a-f0-9-]{36}))(?:\/|$)/
const diskDirectory = '/dev/disk/by-umbrel-id'

// zpool status --json --json-int --json-flat-vdevs, reduced to what the data pools read. A guid exceeds
// Number's precision, so a vdev is addressed by its name, which is the guid's text for a missing disk.
type ZpoolVdev = {name: string; vdev_type: string; guid: number; path?: string; state: string}
type ZpoolScan = {
	function: 'SCRUB' | 'RESILVER'
	state: 'SCANNING' | 'FINISHED' | 'CANCELED'
	to_examine: number
	issued: number
	end_time?: number
	errors?: number
}
export type ZpoolPoolStatus = {
	state: string
	error_count?: number
	scan_stats?: ZpoolScan
	vdevs: Record<string, ZpoolVdev>
}

export const dataPoolIssueNotificationPrefix = 'titan-data-pool-issue:'
const monitorInterval = 10 * 60 * 1000
export const scrubInterval = 30 * 24 * 60 * 60 * 1000

// What is wrong with a pool, as a stable signature so each problem is reported once
export function dataPoolIssue(status: ZpoolPoolStatus) {
	if (status.state !== 'ONLINE') return `state:${status.state}`
	if ((status.error_count ?? 0) > 0) return `errors:${status.error_count}`
	const scan = status.scan_stats
	if (scan?.function === 'SCRUB' && scan.state === 'FINISHED' && (scan.errors ?? 0) > 0)
		return `scrub:${scan.end_time ?? 0}:${scan.errors}`
	return undefined
}

// A healthy, idle pool is checked once a month
export function isScrubDue(status: ZpoolPoolStatus, lastScrubStart: number, now: number) {
	if (status.state !== 'ONLINE' || status.scan_stats?.state === 'SCANNING') return false
	if (Object.values(status.vdevs).some(({vdev_type}) => vdev_type === 'replacing')) return false
	return now - lastScrubStart >= scrubInterval
}

// The stored member a leaf vdev belongs to. ZFS partitions whole disks, so it names them by their first partition.
function memberOf(path: string | undefined, devices: readonly string[]) {
	return devices.find((id) => path === join(diskDirectory, id) || path === join(diskDirectory, `${id}-part1`))
}

// The mirror's health per stored member, the failed member and the rebuild progress of a replacement
export function describeMirror(status: ZpoolPoolStatus, devices: readonly string[]) {
	const leaves = Object.values(status.vdevs).filter(({vdev_type}) => vdev_type === 'disk')
	const healthy = new Set(leaves.filter(({state}) => state === 'ONLINE').map(({path}) => memberOf(path, devices)))
	const failed = leaves.filter(({state}) => state !== 'ONLINE')
	const replacing = Object.values(status.vdevs).some(({vdev_type}) => vdev_type === 'replacing')
	const scan = status.scan_stats
	const resilvering = scan?.function === 'RESILVER' && scan.state === 'SCANNING'
	return {
		failedDevices: devices.filter((id) => !healthy.has(id)),
		failedVdevs: failed,
		rebuilding: replacing || resilvering,
		rebuildProgress:
			resilvering && scan.to_examine > 0 ? Math.min(99, Math.floor((scan.issued / scan.to_examine) * 100)) : undefined,
	}
}

function poolName({id}: DataPool) {
	return `titan-data-${id}`
}

function virtualPath({id}: DataPool) {
	return `/External/${dataPoolMountPrefix}${id}`
}

// Mount-table fields octal-escape whitespace and backslashes, even within a filename.
function unescapeMountInfo(value: string) {
	return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)))
}

async function readZfsMounts() {
	const mounts = new Map<string, string>()
	for (const line of (await fse.readFile('/proc/self/mountinfo', 'utf8')).split('\n')) {
		const [mount, filesystem] = line.split(' - ')
		const target = mount?.split(' ')[4]
		const [type, source] = filesystem?.split(' ') ?? []
		if (type === 'zfs' && source && target) mounts.set(unescapeMountInfo(target), unescapeMountInfo(source))
	}
	return mounts
}

async function isUnusedDisk(device: StorageDevice) {
	const expectedPath = `/dev/${device.device}`
	const diskPath = join(diskDirectory, device.id!)
	if ((await fse.realpath(diskPath)) !== expectedPath) return false
	const {stdout} = await $`lsblk --json --output KNAME,TYPE,RO,MOUNTPOINTS --tree ${diskPath}`
	const {blockdevices} = JSON.parse(stdout) as {
		blockdevices: Array<{
			kname: string
			type: string
			ro: boolean
			mountpoints: Array<string | null>
			children?: object[]
		}>
	}
	const [disk] = blockdevices
	if (blockdevices.length !== 1 || !disk || disk.kname !== device.device || disk.type !== 'disk' || disk.ro)
		return false
	if (disk.children?.length || disk.mountpoints.some(Boolean)) return false
	if ((await fse.readdir(`/sys/class/block/${device.device}/holders`)).length) return false
	const {stdout: signatures} = await $`wipefs --no-act --noheadings --output TYPE ${diskPath}`
	return signatures.trim() === ''
}

export default class DataPools {
	#queue = new PQueue({concurrency: 1})
	#stopListening?: () => void
	#monitor?: NodeJS.Timeout
	#logger: Umbreld['logger']
	#umbreld: Umbreld

	constructor(umbreld: Umbreld) {
		this.#umbreld = umbreld
		this.#logger = umbreld.logger.createChildLogger('hardware:data-pools')
	}

	async #pools() {
		return (await this.#umbreld.store.get('dataPools')) ?? []
	}

	async memberIds() {
		return new Set((await this.#pools()).flatMap(({devices}) => devices))
	}

	async availableDevices() {
		const reserved = await this.memberIds()
		const devices = await this.#umbreld.hardware.internalStorage.getDevices({readSmart: false})
		const candidates = devices.filter(
			(device): device is StorageDevice & {id: string} =>
				!!device.id && device.isSystemDrive === false && !reserved.has(device.id) && device.size >= 1024 ** 3,
		)
		const checked = await Promise.all(
			candidates.map(async (device) => ((await isUnusedDisk(device).catch(() => false)) ? device : undefined)),
		)
		return checked.filter((device) => device !== undefined)
	}

	// Disks that only hold what is left of a data pool Titan no longer knows, such as a pool
	// that was forgotten while its disks were unplugged
	async leftoverDisks() {
		const reserved = await this.memberIds()
		const known = new Set((await this.#pools()).map(poolName))
		const devices = await this.#umbreld.hardware.internalStorage.getDevices({readSmart: false})
		const leftovers = await Promise.all(
			devices.map(async (device) => {
				if (!device.id || device.isSystemDrive !== false || reserved.has(device.id)) return undefined
				const partition = join(diskDirectory, `${device.id}-part1`)
				if (!(await fse.pathExists(partition))) return undefined
				// lsblk answers from the udev database, so a sleeping disk stays asleep
				const result = await $({
					reject: false,
					timeout: 10_000,
				})`lsblk --json --nodeps --output FSTYPE,LABEL ${partition}`
				const [probed] =
					result.exitCode === 0
						? (JSON.parse(result.stdout).blockdevices as Array<{fstype?: string | null; label?: string | null}>)
						: []
				const label = probed?.label ?? ''
				if (probed?.fstype !== 'zfs_member' || !label.startsWith('titan-data-')) return undefined
				// A pool Titan still knows is never a leftover, even while ZFS has it imported
				if (known.has(label)) return undefined
				return {id: device.id, name: device.name, serial: device.serial, size: device.size, pool: label}
			}),
		)
		return leftovers.filter((disk) => disk !== undefined)
	}

	async wipeLeftoverDisk(id: string) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool disk cleanup', () =>
			this.#queue.add(async () => {
				const leftover = (await this.leftoverDisks()).find((disk) => disk.id === id)
				if (!leftover) throw new Error('[data-pool-disks-unavailable]')
				const {pool} = leftover
				const disk = join(diskDirectory, id)
				const partition = `${disk}-part1`
				// ZFS may have imported the forgotten pool on its own. Release it before clearing its disk.
				if ((await $({reject: false, timeout: 15_000})`zpool list -H -o name ${pool}`).exitCode === 0) {
					await $({timeout: 60_000})`zpool export -f ${pool}`
				}
				await $({reject: false})`zpool labelclear -f ${partition}`
				await $`wipefs --all ${partition}`
				await $`wipefs --all ${disk}`
				await $({reject: false, timeout: 30_000})`udevadm settle`
				this.#logger.log(`Cleared the leftover data pool disk ${id}`)
				return true
			}),
		)
	}

	#mountPath(pool: DataPool) {
		return this.#umbreld.files.virtualToSystemPathUnsafe(virtualPath(pool))
	}

	async assertMounted(path: string) {
		const match = path.match(dataPoolPathPattern)
		if (!match) return
		const pool = (await this.#pools()).find(({id}) => id === match[2])
		if (!pool || (await readZfsMounts()).get(this.#mountPath(pool)) !== poolName(pool)) {
			throw new Error('[data-pool-unavailable]')
		}
	}

	async #importAndMount(pool: DataPool) {
		const name = poolName(pool)
		const mountPath = this.#mountPath(pool)
		if ((await readZfsMounts()).get(mountPath) === name) return false

		const imported = await $({reject: false, timeout: 15_000})`zpool list -H -o name ${name}`
		if (imported.exitCode !== 0) {
			const devices = pool.devices.flatMap((id) => [join(diskDirectory, id), join(diskDirectory, `${id}-part1`)])
			// Import only the recorded pool, searching only its own disks. A mirror may come up degraded.
			const present = await Promise.all(devices.map(async (device) => ((await fse.pathExists(device)) ? device : null)))
			const search = present.flatMap((device) => (device ? ['-d', device] : []))
			if (search.length === 0) return false
			const result = await $({reject: false, timeout: 15_000})`zpool import -N -o cachefile=none ${search} ${name}`
			if (result.exitCode !== 0) {
				this.#logger.log(`Could not import ${name}: ${result.stderr}`)
				return false
			}
		}

		await fse.ensureDir(mountPath, {mode: 0o500})
		const stats = await fse.lstat(mountPath)
		if (
			!stats.isDirectory() ||
			(await fse.realpath(mountPath)) !== mountPath ||
			(await fse.readdir(mountPath)).length
		) {
			throw new Error('[data-pool-mountpoint-in-use]')
		}
		await $({timeout: 15_000})`mount -t zfs -o nodev,nosuid ${name} ${mountPath}`
		await this.#umbreld.files.chownSystemPath(mountPath)
		return true
	}

	async start() {
		const mountPools = () =>
			this.#queue.add(async () => {
				const results = await Promise.all(
					(await this.#pools()).map((pool) =>
						this.#importAndMount(pool).catch((error) => {
							this.#logger.error(`Could not mount ${poolName(pool)}`, error)
							return false
						}),
					),
				)
				return results.some(Boolean)
			})
		await mountPools()
		await this.#check()
		this.#stopListening = this.#umbreld.eventBus.on('system:disk:change', async () => {
			if (await mountPools()) await this.#umbreld.files.samba.applyShares()
			await this.#check()
		})
		this.#monitor = setInterval(() => void this.#check(), monitorInterval)
	}

	// Report degraded pools and data errors, and start the monthly scrub
	async #check() {
		try {
			for (const pool of await this.#pools()) {
				const status = await this.#status(pool).catch(() => undefined)
				if (!status) continue
				const issue = dataPoolIssue(status)
				const alerts = (await this.#umbreld.store.get('dataPoolAlerts')) ?? {}
				if (issue && alerts[pool.id] !== issue) {
					this.#logger.log(`${poolName(pool)} needs attention: ${issue}`)
					await this.#umbreld.notifications.add(`${dataPoolIssueNotificationPrefix}${pool.id}`)
					await this.#umbreld.store.set('dataPoolAlerts', {...alerts, [pool.id]: issue})
				} else if (!issue && alerts[pool.id]) {
					const {[pool.id]: _, ...rest} = alerts
					await this.#umbreld.store.set('dataPoolAlerts', rest)
				}

				const now = Date.now()
				const scrubs = (await this.#umbreld.store.get('dataPoolScrubs')) ?? {}
				// Start counting from the first check of a pool
				if (scrubs[pool.id] === undefined) {
					await this.#umbreld.store.set('dataPoolScrubs', {...scrubs, [pool.id]: now})
					continue
				}
				if (!isScrubDue(status, scrubs[pool.id], now)) continue
				await this.#umbreld.hardware.raid
					.withAdditionalPoolMutation('additional RAID pool scrub', async () => {
						await $({timeout: 30_000})`zpool scrub ${poolName(pool)}`
						await this.#umbreld.store.set('dataPoolScrubs', {...scrubs, [pool.id]: now})
						this.#logger.log(`Started the monthly scrub of ${poolName(pool)}`)
					})
					.catch((error) => this.#logger.error(`Could not scrub ${poolName(pool)} yet`, error))
			}
		} catch (error) {
			this.#logger.error('Could not check the data pools', error)
		}
	}

	async stop() {
		this.#stopListening?.()
		clearInterval(this.#monitor)
		await this.#queue.add(async () => {
			const mounts = await readZfsMounts()
			await Promise.all(
				(await this.#pools()).map(async (pool) => {
					const path = this.#mountPath(pool)
					try {
						if (mounts.get(path) === poolName(pool)) await $({timeout: 10_000})`umount ${path}`
						await $({reject: false, timeout: 10_000})`zpool export ${poolName(pool)}`
					} catch (error) {
						this.#logger.error(`Could not export ${poolName(pool)}`, error)
					}
				}),
			)
		})
	}

	async #status(pool: DataPool) {
		const result = await $({
			reject: false,
			timeout: 15_000,
		})`zpool status --json --json-int --json-flat-vdevs ${poolName(pool)}`
		if (result.exitCode !== 0) return undefined
		return (JSON.parse(result.stdout) as {pools?: Record<string, ZpoolPoolStatus>}).pools?.[poolName(pool)]
	}

	async create(name: string, devices: [string, string]) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool creation', () =>
			this.#queue.add(async () => {
				const pools = await this.#pools()
				if (pools.some((pool) => pool.name.toLowerCase() === name.toLowerCase()))
					throw new Error('[data-pool-name-in-use]')
				const eligible = new Map((await this.availableDevices()).map((device) => [device.id, device]))
				const first = eligible.get(devices[0])
				const second = eligible.get(devices[1])
				if (!first || !second || first.device === second.device) throw new Error('[data-pool-disks-unavailable]')

				const pool = {id: randomUUID(), name, devices}
				await this.#umbreld.store.set('dataPools', [...pools, pool])
				try {
					if (!(await isUnusedDisk(first)) || !(await isUnusedDisk(second)))
						throw new Error('[data-pool-disks-unavailable]')
					const paths = devices.map((device) => join(diskDirectory, device))
					await $`zpool create -o cachefile=none -o failmode=continue -o ashift=12 -O compression=lz4 -m legacy ${poolName(pool)} mirror ${paths}`
				} catch (error) {
					const result = await $({reject: false})`zpool list -H -o name ${poolName(pool)}`
					if (result.exitCode !== 0) await this.#umbreld.store.set('dataPools', pools)
					throw error
				}
				try {
					await this.#importAndMount(pool)
				} catch (error) {
					this.#logger.error(`Created ${poolName(pool)} but it could not be mounted`, error)
				}
				return true
			}),
		)
	}

	async list() {
		const pools = await this.#pools()
		if (pools.length === 0) return []
		const mounts = await readZfsMounts()
		const result = await $({reject: false, timeout: 5_000})`zpool list -Hp -o name,health,size,alloc`
		const status = new Map(result.stdout.split('\n').map((row) => [row.split('\t')[0], row.split('\t').slice(1)]))
		return Promise.all(
			pools.map(async (pool) => {
				const [health, size, used] = status.get(poolName(pool)) ?? []
				const mirror = health ? await this.#status(pool).catch(() => undefined) : undefined
				const details = mirror ? describeMirror(mirror, pool.devices) : undefined
				return {
					...pool,
					path: virtualPath(pool),
					mounted: mounts.get(this.#mountPath(pool)) === poolName(pool),
					health: health ?? 'UNAVAILABLE',
					size: Number(size) || 0,
					used: Number(used) || 0,
					failedDevices: details?.failedDevices ?? [],
					rebuilding: details?.rebuilding ?? false,
					rebuildProgress: details?.rebuildProgress,
				}
			}),
		)
	}

	// Rebuild a degraded mirror onto a free internal disk in place of its failed or missing member
	async replaceDevice(id: string, newDevice: string) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool disk replacement', () =>
			this.#queue.add(async () => {
				const pools = await this.#pools()
				const pool = pools.find((candidate) => candidate.id === id)
				if (!pool) throw new Error('[data-pool-not-found]')
				const status = await this.#status(pool)
				if (!status) throw new Error('[data-pool-unavailable]')
				const mirror = describeMirror(status, pool.devices)
				if (mirror.rebuilding) throw new Error('[data-pool-rebuild-in-progress]')
				if (status.state !== 'DEGRADED' || mirror.failedDevices.length !== 1 || mirror.failedVdevs.length !== 1)
					throw new Error('[data-pool-not-degraded]')
				const [failedDevice] = mirror.failedDevices
				const [failedVdev] = mirror.failedVdevs
				const replacement = (await this.availableDevices()).find((device) => device.id === newDevice)
				if (!replacement || !(await isUnusedDisk(replacement))) throw new Error('[data-pool-disks-unavailable]')

				// Reserve the new disk before ZFS writes to it, like a new pool
				const devices = pool.devices.map((device) => (device === failedDevice ? newDevice : device)) as [string, string]
				await this.#umbreld.store.set(
					'dataPools',
					pools.map((candidate) => (candidate.id === id ? {...candidate, devices} : candidate)),
				)
				try {
					await $({
						timeout: 60_000,
					})`zpool replace ${poolName(pool)} ${failedVdev.name} ${join(diskDirectory, newDevice)}`
				} catch (error) {
					const after = await this.#status(pool).catch(() => undefined)
					const attached = after && Object.values(after.vdevs).some(({path}) => memberOf(path, [newDevice]))
					if (!attached) await this.#umbreld.store.set('dataPools', pools)
					throw error
				}
				this.#logger.log(`Replacing ${failedDevice} with ${newDevice} in ${poolName(pool)}`)
				return true
			}),
		)
	}

	// Delete a pool and everything on it, and free its disks for other pools
	async remove(id: string) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool deletion', () =>
			this.#queue.add(async () => {
				const pool = (await this.#pools()).find((candidate) => candidate.id === id)
				if (!pool) throw new Error('[data-pool-not-found]')
				const path = virtualPath(pool)
				const machines = await this.#umbreld.machines.machinesWithDisksWithin(path)
				if (machines.length) throw new Error(`[data-pool-used-by-machine] ${machines.join(', ')}`)
				const apps = await this.#umbreld.apps.getAppsUsingStorageSource(path)
				if (apps.length) throw new Error(`[data-pool-used-by-app] ${apps.join(', ')}`)

				const releaseMachines = await this.#umbreld.machines.blockStoragePaths([path])
				let releaseClouds: (() => void) | undefined
				try {
					releaseClouds = await this.#umbreld.files.cloud.blockExternalStorage([{mountPaths: [path]}])
					await this.#umbreld.files.samba.removeSharesWithin(path)
					const mountPath = this.#mountPath(pool)
					const name = poolName(pool)
					if ((await readZfsMounts()).get(mountPath) === name) {
						// Files watchers can hold the mount for a moment
						await pRetry(() => $({timeout: 30_000})`umount ${mountPath}`, {retries: 5, minTimeout: 500, factor: 1})
					}
					if ((await $({reject: false, timeout: 15_000})`zpool list -H -o name ${name}`).exitCode === 0) {
						await $({timeout: 60_000})`zpool destroy ${name}`
						for (const device of pool.devices) {
							const disk = join(diskDirectory, device)
							if (!(await fse.pathExists(disk))) continue
							const partition = `${disk}-part1`
							if (await fse.pathExists(partition)) {
								await $({reject: false})`zpool labelclear -f ${partition}`
								await $({reject: false})`wipefs --all ${partition}`
							}
							await $`wipefs --all ${disk}`
						}
						await $({reject: false, timeout: 30_000})`udevadm settle`
					}
					// A pool that is absent is only forgotten. Its disks keep their data.
					await this.#umbreld.store.set(
						'dataPools',
						(await this.#pools()).filter((candidate) => candidate.id !== id),
					)
					for (const key of ['dataPoolAlerts', 'dataPoolScrubs'] as const) {
						const {[id]: _, ...rest} = (await this.#umbreld.store.get(key)) ?? {}
						await this.#umbreld.store.set(key, rest)
					}
					await this.#umbreld.notifications.clear(`${dataPoolIssueNotificationPrefix}${id}`).catch(() => {})
					await fse.rmdir(mountPath).catch(() => {})
				} finally {
					releaseClouds?.()
					releaseMachines()
				}
				this.#umbreld.eventBus.emit('files:external-storage:change')
				return true
			}),
		)
	}

	async mountedLocations() {
		const pools = await this.#pools()
		if (pools.length === 0) return []
		const mounts = await readZfsMounts()
		return pools
			.filter((pool) => mounts.get(this.#mountPath(pool)) === poolName(pool))
			.map((pool) => ({name: pool.name, path: virtualPath(pool)}))
	}
}
