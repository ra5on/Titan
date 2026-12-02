import {randomUUID} from 'node:crypto'
import {join} from 'node:path'

import {$} from 'execa'
import fse from 'fs-extra'
import PQueue from 'p-queue'
import pRetry from 'p-retry'

import type Umbreld from '../../index.ts'
import type {StorageDevice} from './internal-storage.ts'

// A pool on one disk, without redundancy, or a mirror of two (RAID 1)
export type DataPoolLayout = 'single' | 'mirror'
export type DataPool = {id: string; name: string; layout: DataPoolLayout; devices: string[]}
// Pools stored by Titan 0.3 to 0.5 are all two-disk mirrors without a layout
export type StoredDataPool = Omit<DataPool, 'layout'> & {layout?: DataPoolLayout}

export function normalizeStoredPools(pools: readonly StoredDataPool[]): DataPool[] {
	return pools.map((pool) => ({...pool, layout: pool.layout ?? 'mirror'}))
}

// The number of disks each layout takes
export function assertPoolLayout(layout: DataPoolLayout, devices: readonly string[]) {
	const expected = layout === 'single' ? 1 : 2
	if (devices.length !== expected || new Set(devices).size !== devices.length) {
		throw new Error('[data-pool-layout-invalid]')
	}
}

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

// A single-disk pool gains its second disk in two steps: the disk is reserved in the store, then attached.
// After a crash between them, the pool's status tells which happened: an attached disk makes it a mirror,
// otherwise the reservation is dropped. Returns the corrected pool, or undefined if nothing changes.
export function reconcileMirrorAddition(pool: DataPool, status: ZpoolPoolStatus): DataPool | undefined {
	if (pool.layout !== 'single' || pool.devices.length !== 2) return undefined
	const [first, added] = pool.devices
	const leaves = Object.values(status.vdevs).filter(({vdev_type}) => vdev_type === 'disk')
	if (leaves.some(({path}) => memberOf(path, [added]))) return {...pool, layout: 'mirror'}
	return {...pool, devices: [first]}
}

// After zpool attach failed or timed out. Only a status that shows the new disk missing releases it, and one
// that shows it attached makes the pool a mirror. Without a status the reservation stays, and the next start
// settles it. Returns the pool to store, or undefined to keep the reservation.
export function settleFailedMirrorAddition(reserved: DataPool, status: ZpoolPoolStatus | undefined) {
	return status ? reconcileMirrorAddition(reserved, status) : undefined
}

// The disk being added as a mirror, while the addition hasn't finished
export function addingDevice(pool: DataPool) {
	return pool.layout === 'single' && pool.devices.length === 2 ? pool.devices[1] : undefined
}

// What lsblk and sysfs show of a disk and its partitions
export type DiskProbe = {
	kname: string
	type: string
	ro: boolean
	size: number
	fstype?: string | null
	label?: string | null
	mountpoints: Array<string | null>
	holders: string[]
	children?: DiskProbe[]
}
export type DiskContent = {name: string; fstype: string | null; label: string | null; size: number}
export type DiskInUseReason = 'unreadable' | 'mounted' | 'holders' | 'imported-pool' | 'main-raid'
export type DiskInspection =
	| {status: 'free'; contents: DiskContent[]}
	| {status: 'has-data'; contents: DiskContent[]; leftoverPool?: string}
	| {status: 'in-use'; reason: DiskInUseReason; contents: DiskContent[]}

// Whether a disk that is neither a system drive nor a member of a RAID can hold a new pool as it is, holds
// data that has to be deleted first, or is in use by something else and must be left alone
export function classifyDisk({
	disk,
	device,
	signatures,
	importedPools,
	knownPools,
	mainPools,
}: {
	disk: DiskProbe | undefined
	// The kernel name the disk's stable ID resolves to
	device: string
	// What wipefs finds on the whole disk
	signatures: readonly string[]
	// The pools ZFS has imported, or undefined if that couldn't be read
	importedPools: ReadonlySet<string> | undefined
	knownPools: ReadonlySet<string>
	// The names of the main storage pool
	mainPools: ReadonlySet<string>
}): DiskInspection {
	if (!disk || disk.kname !== device || disk.type !== 'disk' || disk.ro) {
		return {status: 'in-use', reason: 'unreadable', contents: []}
	}
	const parts = disk.children ?? []
	const contents: DiskContent[] = parts.length
		? parts.map(({kname, fstype, label, size}) => ({name: kname, fstype: fstype ?? null, label: label ?? null, size}))
		: disk.fstype || signatures.length
			? [{name: disk.kname, fstype: disk.fstype ?? signatures[0] ?? null, label: disk.label ?? null, size: disk.size}]
			: []
	const all = [disk, ...parts]
	if (all.some(({mountpoints}) => mountpoints.some(Boolean))) return {status: 'in-use', reason: 'mounted', contents}
	if (all.some(({holders}) => holders.length > 0)) return {status: 'in-use', reason: 'holders', contents}
	let leftoverPool: string | undefined
	for (const {fstype, label} of all) {
		if (fstype !== 'zfs_member') continue
		// The main storage keeps the system's data, imported or not, such as while a drive is out of its array
		if (label && (mainPools.has(label) || label.startsWith('umbrelos'))) {
			return {status: 'in-use', reason: 'main-raid', contents}
		}
		// Without knowing what ZFS uses, no ZFS disk is safe to clear
		if (!importedPools || !label) return {status: 'in-use', reason: 'unreadable', contents}
		// What is left of a Titan pool that Titan no longer knows may be cleared even when ZFS imported it
		if (label.startsWith('titan-data-') && !knownPools.has(label)) leftoverPool = label
		else if (importedPools.has(label)) return {status: 'in-use', reason: 'imported-pool', contents}
	}
	if (contents.length === 0) return {status: 'free', contents}
	return {status: 'has-data', contents, ...(leftoverPool && {leftoverPool})}
}

// A disk as the pools see it. System drives and RAID members are never touched.
export type DiskEntry = {
	id: string
	device: string
	name: string
	model: string
	serial: string
	size: number
	type: StorageDevice['type']
} & ({status: 'excluded'; reason: 'system' | 'main-raid' | 'data-pool'} | DiskInspection)

export const hasRealSerial = (serial: string) => !!serial.trim() && serial.trim().toLowerCase() !== 'unknown'

// The disk IDs of the main storage, from its stored device paths (/dev/disk/by-umbrel-id/<id>, or a partition
// of one) and from its live status
export function mainRaidDiskIds(...lists: ReadonlyArray<readonly string[] | undefined>) {
	const toDiskId = (path: string) => path.replace(/^\/dev\/disk\/by-umbrel-id\//, '').replace(/-part\d+$/, '')
	return new Set(lists.flatMap((list) => list ?? []).map(toDiskId))
}

// Why a disk can't be prepared for pools, or undefined if it can. The owner confirms by typing its serial.
export function prepareDiskRefusal(entry: DiskEntry | undefined, serial: string) {
	if (!entry) return '[data-pool-disks-unavailable]'
	if (entry.status === 'excluded') return '[data-pool-disk-protected]'
	if (entry.status === 'in-use') return '[data-pool-disk-in-use]'
	// A disk without a real serial can't be told apart by the owner, so it is never cleared
	if (!hasRealSerial(entry.serial) || serial.trim() !== entry.serial.trim()) return '[data-pool-serial-mismatch]'
	return undefined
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

type LsblkDevice = Omit<DiskProbe, 'holders' | 'children' | 'size'> & {size: number | string; children?: LsblkDevice[]}

// A disk another device is built on, such as an md array or device mapper, is in use. Only a missing holders
// directory means there are none; anything else leaves the disk unreadable rather than free.
async function readHolders(kname: string) {
	try {
		return await fse.readdir(`/sys/class/block/${kname}/holders`)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
		throw error
	}
}

// The pools ZFS has imported. Throws if ZFS can't say, so no ZFS disk is taken for unused.
async function readImportedPools() {
	const {stdout} = await $({timeout: 15_000})`zpool list -H -o name`
	return new Set(stdout.split('\n').filter(Boolean))
}

type KnownPools = {
	importedPools: ReadonlySet<string> | undefined
	knownPools: ReadonlySet<string>
	mainPools: ReadonlySet<string>
}

// Look at a disk without writing to it. lsblk answers from the udev database, and wipefs only reads.
async function inspectDisk(device: StorageDevice & {id: string}, pools: KnownPools): Promise<DiskInspection> {
	const diskPath = join(diskDirectory, device.id)
	if ((await fse.realpath(diskPath)) !== `/dev/${device.device}`) {
		return {status: 'in-use', reason: 'unreadable', contents: []}
	}
	const {stdout} = await $`lsblk --json --bytes --output KNAME,TYPE,RO,SIZE,FSTYPE,LABEL,MOUNTPOINTS --tree ${diskPath}`
	const {blockdevices} = JSON.parse(stdout) as {blockdevices: LsblkDevice[]}
	const probe = async ({children, size, ...rest}: LsblkDevice): Promise<DiskProbe> => ({
		...rest,
		size: Number(size) || 0,
		holders: await readHolders(rest.kname),
		...(children?.length && {children: await Promise.all(children.map(probe))}),
	})
	const disk = blockdevices.length === 1 ? await probe(blockdevices[0]) : undefined
	const byUdev = classifyDisk({disk, device: device.device, signatures: [], ...pools})
	// wipefs reads the disk and wakes a sleeping HDD, so it only looks for what udev may have missed
	if (byUdev.status !== 'free') return byUdev
	const {stdout: signatures} = await $`wipefs --no-act --noheadings --output TYPE ${diskPath}`
	return classifyDisk({
		disk,
		device: device.device,
		signatures: signatures
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean),
		...pools,
	})
}

// Sorts the internal disks for the pools. System drives and the disks of the main storage and of the data
// pools are never inspected or offered. A disk that can't be inspected is in use.
export async function listDisks({
	devices,
	mainRaidDisks,
	poolDisks,
	inspect,
}: {
	devices: readonly StorageDevice[]
	mainRaidDisks: ReadonlySet<string>
	poolDisks: ReadonlySet<string>
	inspect: (device: StorageDevice & {id: string}) => Promise<DiskInspection>
}) {
	const entries = await Promise.all(
		devices.map(async (device): Promise<DiskEntry | undefined> => {
			if (!device.id || device.size < 1024 ** 3) return undefined
			const {id, name, model, serial, size, type} = device
			const base = {id, device: device.device, name, model, serial, size, type}
			if (device.isSystemDrive !== false) return {...base, status: 'excluded', reason: 'system'}
			if (mainRaidDisks.has(id)) return {...base, status: 'excluded', reason: 'main-raid'}
			if (poolDisks.has(id)) return {...base, status: 'excluded', reason: 'data-pool'}
			const inspection = await inspect({...device, id}).catch(
				(): DiskInspection => ({status: 'in-use', reason: 'unreadable', contents: []}),
			)
			return {...base, ...inspection}
		}),
	)
	return entries.filter((entry) => entry !== undefined)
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
		return normalizeStoredPools((await this.#umbreld.store.get('dataPools')) ?? [])
	}

	// Write the layout of pools stored before pools had one
	async #migrateStoredPools() {
		const stored = (await this.#umbreld.store.get('dataPools')) ?? []
		if (stored.every(({layout}) => layout)) return
		await this.#umbreld.store.set('dataPools', normalizeStoredPools(stored))
		this.#logger.log('Recorded the layout of existing data pools')
	}

	async memberIds() {
		return new Set((await this.#pools()).flatMap(({devices}) => devices))
	}

	// What the disk inspection needs to know about pools
	async #knownPools(): Promise<KnownPools> {
		const raid = this.#umbreld.hardware.raid
		const mainPool = await raid.configStore.get('raid.poolName').catch(() => undefined)
		return {
			importedPools: await readImportedPools().catch((error) => {
				this.#logger.error('Could not list the imported ZFS pools', error)
				return undefined
			}),
			knownPools: new Set((await this.#pools()).map(poolName)),
			mainPools: new Set(mainPool ? [mainPool] : []),
		}
	}

	// The disks of the main storage, from its configuration and, while it runs, its status
	async #mainRaidDiskIds() {
		const raid = this.#umbreld.hardware.raid
		const status = await raid.getStatus().catch(() => undefined)
		return mainRaidDiskIds(
			(await raid.configStore.get('raid.devices')) as string[] | undefined,
			(await raid.configStore.get('raid.accelerator.devices')) as string[] | undefined,
			status?.devices?.map(({id}) => id),
			status?.accelerator?.devices?.map(({id}) => id),
		)
	}

	// Every internal disk with what the pools may do with it
	async #disks(): Promise<DiskEntry[]> {
		const pools = await this.#pools()
		const known = await this.#knownPools()
		return listDisks({
			devices: await this.#umbreld.hardware.internalStorage.getDevices({readSmart: false}),
			mainRaidDisks: await this.#mainRaidDiskIds(),
			poolDisks: new Set(pools.flatMap(({devices}) => devices)),
			inspect: (device) => inspectDisk(device, known),
		})
	}

	async #isFree(device: StorageDevice & {id: string}) {
		if ((await this.#mainRaidDiskIds()).has(device.id)) return false
		return (await inspectDisk(device, await this.#knownPools()).catch(() => undefined))?.status === 'free'
	}

	// Internal disks that aren't system drives or RAID members: free ones, ones with data that can be
	// cleared for pools, and ones in use elsewhere
	async candidateDisks() {
		return (await this.#disks()).flatMap((entry) => (entry.status === 'excluded' ? [] : [entry]))
	}

	async availableDevices() {
		const free = new Set((await this.#disks()).flatMap(({id, status}) => (status === 'free' ? [id] : [])))
		const devices = await this.#umbreld.hardware.internalStorage.getDevices({readSmart: false})
		return devices.filter((device): device is StorageDevice & {id: string} => !!device.id && free.has(device.id))
	}

	// Delete everything on a disk with data so it can hold a pool. The owner confirms by typing its serial.
	async prepareDisk(id: string, serial: string) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool disk cleanup', () =>
			this.#queue.add(async () => {
				const entry = (await this.#disks()).find((disk) => disk.id === id)
				const refusal = prepareDiskRefusal(entry, serial)
				if (refusal) throw new Error(refusal)
				if (entry?.status !== 'has-data') return true
				const disk = join(diskDirectory, id)
				// ZFS may have imported a forgotten Titan pool on its own. Release it before clearing its disk.
				const pool = entry.leftoverPool
				if (pool && (await $({reject: false, timeout: 15_000})`zpool list -H -o name ${pool}`).exitCode === 0) {
					await $({timeout: 60_000})`zpool export -f ${pool}`
				}
				// The disk's stable ID still has to name the disk that was inspected, and each partition has to be
				// one of its own, so a disk swapped in the meantime is never cleared by mistake
				if ((await fse.realpath(disk)) !== `/dev/${entry.device}`) throw new Error('[data-pool-disks-unavailable]')
				for (const {name} of entry.contents) {
					if (name !== entry.device && !(await fse.pathExists(`/sys/class/block/${entry.device}/${name}`))) {
						throw new Error('[data-pool-disks-unavailable]')
					}
				}
				for (const {name, fstype} of entry.contents) {
					const path = name === entry.device ? disk : `/dev/${name}`
					if (fstype === 'zfs_member') await $({reject: false})`zpool labelclear -f ${path}`
					if (path !== disk) await $`wipefs --all ${path}`
				}
				await $`wipefs --all ${disk}`
				await $({reject: false, timeout: 30_000})`udevadm settle`
				this.#logger.log(`Cleared disk ${id} for data pools`)
				return true
			}),
		)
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
		await this.#migrateStoredPools().catch((error) => this.#logger.error('Could not migrate the data pools', error))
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
				await this.#finishMirrorAdditions()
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

	// Settle a mirror addition that was interrupted, once the pool's status can tell how far it got
	async #finishMirrorAdditions() {
		for (const pool of await this.#pools()) {
			if (pool.layout !== 'single' || pool.devices.length !== 2) continue
			const status = await this.#status(pool).catch(() => undefined)
			const settled = status && reconcileMirrorAddition(pool, status)
			if (!settled) continue
			await this.#umbreld.store.set(
				'dataPools',
				(await this.#pools()).map((candidate) => (candidate.id === pool.id ? settled : candidate)),
			)
			this.#logger.log(`Finished the interrupted mirror addition of ${poolName(pool)} as ${settled.layout}`)
		}
	}

	async #status(pool: DataPool) {
		const result = await $({
			reject: false,
			timeout: 15_000,
		})`zpool status --json --json-int --json-flat-vdevs ${poolName(pool)}`
		if (result.exitCode !== 0) return undefined
		return (JSON.parse(result.stdout) as {pools?: Record<string, ZpoolPoolStatus>}).pools?.[poolName(pool)]
	}

	async create(name: string, layout: DataPoolLayout, devices: string[]) {
		assertPoolLayout(layout, devices)
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool creation', () =>
			this.#queue.add(async () => {
				const pools = await this.#pools()
				if (pools.some((pool) => pool.name.toLowerCase() === name.toLowerCase()))
					throw new Error('[data-pool-name-in-use]')
				const eligible = new Map((await this.availableDevices()).map((device) => [device.id, device]))
				const disks = devices.map((id) => eligible.get(id))
				if (disks.some((disk) => !disk) || new Set(disks.map((disk) => disk?.device)).size !== disks.length)
					throw new Error('[data-pool-disks-unavailable]')

				const pool: DataPool = {id: randomUUID(), name, layout, devices}
				await this.#umbreld.store.set('dataPools', [...pools, pool])
				try {
					for (const disk of disks) if (!(await this.#isFree(disk!))) throw new Error('[data-pool-disks-unavailable]')
					const paths = devices.map((device) => join(diskDirectory, device))
					const vdev = layout === 'mirror' ? ['mirror', ...paths] : paths
					await $`zpool create -o cachefile=none -o failmode=continue -o ashift=12 -O compression=lz4 -m legacy ${poolName(pool)} ${vdev}`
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
				const adding = addingDevice(pool)
				return {
					...pool,
					path: virtualPath(pool),
					mounted: mounts.get(this.#mountPath(pool)) === poolName(pool),
					health: health ?? 'UNAVAILABLE',
					size: Number(size) || 0,
					used: Number(used) || 0,
					// The disk being added isn't a failed member
					failedDevices: (details?.failedDevices ?? []).filter((device) => device !== adding),
					addingDevice: adding,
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
				// A single disk has nothing to rebuild from
				if (pool.layout !== 'mirror') throw new Error('[data-pool-not-degraded]')
				const status = await this.#status(pool)
				if (!status) throw new Error('[data-pool-unavailable]')
				const mirror = describeMirror(status, pool.devices)
				if (mirror.rebuilding) throw new Error('[data-pool-rebuild-in-progress]')
				if (status.state !== 'DEGRADED' || mirror.failedDevices.length !== 1 || mirror.failedVdevs.length !== 1)
					throw new Error('[data-pool-not-degraded]')
				const [failedDevice] = mirror.failedDevices
				const [failedVdev] = mirror.failedVdevs
				const replacement = (await this.availableDevices()).find((device) => device.id === newDevice)
				if (!replacement || !(await this.#isFree(replacement))) throw new Error('[data-pool-disks-unavailable]')

				// Reserve the new disk before ZFS writes to it, like a new pool
				const devices = pool.devices.map((device) => (device === failedDevice ? newDevice : device))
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

	// Turn a healthy single-disk pool into a mirror by attaching a free disk at least as large
	async addMirror(id: string, newDevice: string) {
		return this.#umbreld.hardware.raid.withAdditionalPoolMutation('additional RAID pool mirror addition', () =>
			this.#queue.add(async () => {
				const pools = await this.#pools()
				const pool = pools.find((candidate) => candidate.id === id)
				if (!pool) throw new Error('[data-pool-not-found]')
				if (pool.layout !== 'single' || pool.devices.length !== 1) throw new Error('[data-pool-not-single]')
				const status = await this.#status(pool)
				if (!status || status.state !== 'ONLINE') throw new Error('[data-pool-unavailable]')
				if (describeMirror(status, pool.devices).rebuilding) throw new Error('[data-pool-rebuild-in-progress]')
				const [existing] = pool.devices
				const leaf = Object.values(status.vdevs).find(
					({vdev_type, path}) => vdev_type === 'disk' && memberOf(path, [existing]),
				)
				if (!leaf?.path) throw new Error('[data-pool-unavailable]')
				const free = await this.availableDevices()
				const addition = free.find((device) => device.id === newDevice)
				if (!addition || !(await this.#isFree(addition))) throw new Error('[data-pool-disks-unavailable]')
				const current = (await this.#umbreld.hardware.internalStorage.getDevices({readSmart: false})).find(
					(device) => device.id === existing,
				)
				if (!current || addition.size < current.size) throw new Error('[data-pool-disk-too-small]')

				// Reserve the new disk before ZFS writes to it. The pool only becomes a mirror once it is attached.
				const reserve = (devices: string[], layout: DataPoolLayout) =>
					this.#umbreld.store.set(
						'dataPools',
						pools.map((candidate) => (candidate.id === id ? {...candidate, layout, devices} : candidate)),
					)
				await reserve([existing, newDevice], 'single')
				try {
					await $({timeout: 60_000})`zpool attach ${poolName(pool)} ${leaf.path} ${join(diskDirectory, newDevice)}`
				} catch (error) {
					const after = await this.#status(pool).catch(() => undefined)
					const settled = settleFailedMirrorAddition({...pool, devices: [existing, newDevice]}, after)
					if (settled) await reserve(settled.devices, settled.layout)
					throw error
				}
				await reserve([existing, newDevice], 'mirror')
				this.#logger.log(`Added ${newDevice} as a mirror of ${existing} in ${poolName(pool)}`)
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
