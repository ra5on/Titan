import {describe, expect, test, vi} from 'vitest'

import type {StorageDevice} from './internal-storage.ts'

import {
	assertPoolLayout,
	classifyDisk,
	dataPoolIssue,
	describeMirror,
	isScrubDue,
	normalizeStoredPools,
	prepareDiskRefusal,
	addingDevice,
	listDisks,
	mainRaidDiskIds,
	reconcileMirrorAddition,
	scrubInterval,
	settleFailedMirrorAddition,
	type DiskEntry,
	type DiskProbe,
	type DiskInspection,
	type ZpoolPoolStatus,
} from './data-pools.ts'

const devices = ['sata-a', 'sata-b'] as const
const root = {name: 'titan-data-x', vdev_type: 'root', guid: 1, state: 'DEGRADED'}
const mirror = {name: 'mirror-0', vdev_type: 'mirror', guid: 2, state: 'DEGRADED'}

test('finds the missing member of a degraded mirror by its last known path', () => {
	const status: ZpoolPoolStatus = {
		state: 'DEGRADED',
		vdevs: {
			root,
			'mirror-0': mirror,
			'sata-a-part1': {
				name: 'sata-a-part1',
				vdev_type: 'disk',
				guid: 3,
				state: 'ONLINE',
				path: '/dev/disk/by-umbrel-id/sata-a-part1',
			},
			'9876543210987654321': {
				name: '9876543210987654321',
				vdev_type: 'disk',
				guid: 9876543210987654321,
				state: 'UNAVAIL',
				path: '/dev/disk/by-umbrel-id/sata-b-part1',
			},
		},
	}
	const result = describeMirror(status, devices)
	expect(result.failedDevices).toEqual(['sata-b'])
	expect(result.failedVdevs.map(({name}) => name)).toEqual(['9876543210987654321'])
	expect(result.rebuilding).toBe(false)
	expect(result.rebuildProgress).toBeUndefined()
})

test('reports a running replacement and its progress', () => {
	const status: ZpoolPoolStatus = {
		state: 'DEGRADED',
		scan_stats: {function: 'RESILVER', state: 'SCANNING', to_examine: 200, issued: 101},
		vdevs: {
			root,
			'mirror-0': mirror,
			'replacing-1': {name: 'replacing-1', vdev_type: 'replacing', guid: 5, state: 'DEGRADED'},
			'sata-a-part1': {
				name: 'sata-a-part1',
				vdev_type: 'disk',
				guid: 3,
				state: 'ONLINE',
				path: '/dev/disk/by-umbrel-id/sata-a-part1',
			},
			'1234': {
				name: '1234',
				vdev_type: 'disk',
				guid: 1234,
				state: 'UNAVAIL',
				path: '/dev/disk/by-umbrel-id/sata-old-part1',
			},
			'sata-b-part1': {
				name: 'sata-b-part1',
				vdev_type: 'disk',
				guid: 6,
				state: 'ONLINE',
				path: '/dev/disk/by-umbrel-id/sata-b-part1',
			},
		},
	}
	const result = describeMirror(status, devices)
	expect(result.failedDevices).toEqual([])
	expect(result.rebuilding).toBe(true)
	expect(result.rebuildProgress).toBe(50)
})

test('a healthy mirror has no failed members', () => {
	const disk = (id: string, guid: number) => ({
		name: id,
		vdev_type: 'disk',
		guid,
		state: 'ONLINE',
		path: `/dev/disk/by-umbrel-id/${id}-part1`,
	})
	const status: ZpoolPoolStatus = {
		state: 'ONLINE',
		scan_stats: {function: 'RESILVER', state: 'FINISHED', to_examine: 1, issued: 1},
		vdevs: {root, 'mirror-0': mirror, a: disk('sata-a', 3), b: disk('sata-b', 4)},
	}
	expect(describeMirror(status, devices)).toMatchObject({failedDevices: [], failedVdevs: [], rebuilding: false})
})

test('reports each pool problem once by a stable signature', () => {
	const vdevs = {root}
	expect(dataPoolIssue({state: 'ONLINE', vdevs})).toBeUndefined()
	expect(dataPoolIssue({state: 'DEGRADED', vdevs})).toBe('state:DEGRADED')
	expect(dataPoolIssue({state: 'ONLINE', error_count: 2, vdevs})).toBe('errors:2')
	const scrub = {function: 'SCRUB', state: 'FINISHED', to_examine: 1, issued: 1, end_time: 77} as const
	expect(dataPoolIssue({state: 'ONLINE', scan_stats: {...scrub, errors: 0}, vdevs})).toBeUndefined()
	expect(dataPoolIssue({state: 'ONLINE', scan_stats: {...scrub, errors: 3}, vdevs})).toBe('scrub:77:3')
})

test('scrubs a healthy idle pool once a month', () => {
	const vdevs = {root}
	const now = 10 * scrubInterval
	expect(isScrubDue({state: 'ONLINE', vdevs}, now - scrubInterval, now)).toBe(true)
	expect(isScrubDue({state: 'ONLINE', vdevs}, now - scrubInterval + 1, now)).toBe(false)
	expect(isScrubDue({state: 'DEGRADED', vdevs}, 0, now)).toBe(false)
	const scanning = {function: 'SCRUB', state: 'SCANNING', to_examine: 1, issued: 0} as const
	expect(isScrubDue({state: 'ONLINE', scan_stats: scanning, vdevs}, 0, now)).toBe(false)
})

const leaf = (id: string, guid: number, state = 'ONLINE') => ({
	name: `${id}-part1`,
	vdev_type: 'disk',
	guid,
	state,
	path: `/dev/disk/by-umbrel-id/${id}-part1`,
})

test('pools stored before layouts are two-disk mirrors', () => {
	expect(
		normalizeStoredPools([
			{id: 'a', name: 'Alt', devices: ['sata-a', 'sata-b']},
			{id: 'b', name: 'Neu', layout: 'single', devices: ['sata-c']},
		]),
	).toEqual([
		{id: 'a', name: 'Alt', layout: 'mirror', devices: ['sata-a', 'sata-b']},
		{id: 'b', name: 'Neu', layout: 'single', devices: ['sata-c']},
	])
})

test('a single pool takes one disk and a mirror two different ones', () => {
	expect(() => assertPoolLayout('single', ['sata-a'])).not.toThrow()
	expect(() => assertPoolLayout('mirror', ['sata-a', 'sata-b'])).not.toThrow()
	for (const [layout, devices] of [
		['single', []],
		['single', ['sata-a', 'sata-b']],
		['mirror', ['sata-a']],
		['mirror', ['sata-a', 'sata-a']],
		['mirror', ['sata-a', 'sata-b', 'sata-c']],
	] as const) {
		expect(() => assertPoolLayout(layout, devices), `${layout} ${devices}`).toThrow('[data-pool-layout-invalid]')
	}
})

test('a failed disk of a single pool is reported, with nothing to rebuild from', () => {
	const status: ZpoolPoolStatus = {
		state: 'SUSPENDED',
		vdevs: {root, x: leaf('sata-a', 3, 'FAULTED')},
	}
	expect(describeMirror(status, ['sata-a'])).toMatchObject({failedDevices: ['sata-a'], rebuilding: false})
	const healthy: ZpoolPoolStatus = {state: 'ONLINE', vdevs: {root, x: leaf('sata-a', 3)}}
	expect(describeMirror(healthy, ['sata-a'])).toMatchObject({failedDevices: [], rebuilding: false})
})

test('settles a mirror addition that was interrupted by how far ZFS got', () => {
	const pool = {id: 'p', name: 'Pool', layout: 'single' as const, devices: ['sata-a', 'sata-b']}
	// The disk was attached before the crash, so the pool is a mirror now
	const attached: ZpoolPoolStatus = {
		state: 'ONLINE',
		scan_stats: {function: 'RESILVER', state: 'SCANNING', to_examine: 10, issued: 5},
		vdevs: {root, 'mirror-0': mirror, a: leaf('sata-a', 3), b: leaf('sata-b', 4)},
	}
	expect(reconcileMirrorAddition(pool, attached)).toEqual({...pool, layout: 'mirror'})
	// The crash came before the attach, so the reserved disk is released again
	const notAttached: ZpoolPoolStatus = {state: 'ONLINE', vdevs: {root, a: leaf('sata-a', 3)}}
	expect(reconcileMirrorAddition(pool, notAttached)).toEqual({...pool, devices: ['sata-a']})
	// Finished pools are left alone
	expect(reconcileMirrorAddition({...pool, devices: ['sata-a']}, notAttached)).toBeUndefined()
	expect(reconcileMirrorAddition({...pool, layout: 'mirror'}, attached)).toBeUndefined()
})

describe('classifyDisk()', () => {
	const disk = (extra: Partial<DiskProbe> = {}): DiskProbe => ({
		kname: 'sdb',
		type: 'disk',
		ro: false,
		size: 2_000_000_000_000,
		mountpoints: [null],
		holders: [],
		...extra,
	})
	const partition = (extra: Partial<DiskProbe> = {}): DiskProbe => ({
		kname: 'sdb1',
		type: 'part',
		ro: false,
		size: 1_999_000_000_000,
		fstype: 'ext4',
		label: 'Backup',
		mountpoints: [null],
		holders: [],
		...extra,
	})
	const classify = (
		probe: DiskProbe | undefined,
		{signatures = [] as string[], imported = [] as string[] | null} = {},
	) =>
		classifyDisk({
			disk: probe,
			device: 'sdb',
			signatures,
			// null: the imported pools couldn't be read
			importedPools: imported === null ? undefined : new Set(imported),
			knownPools: new Set(['titan-data-known']),
			mainPools: new Set(['umbrelos-1a2b3c4d']),
		})

	test("the main storage's disks are in use even while its pool isn't imported", () => {
		for (const label of ['umbrelos-1a2b3c4d', 'umbrelos-other']) {
			const member = disk({children: [partition({kname: 'sdb2', fstype: 'zfs_member', label})]})
			expect(classify(member)).toMatchObject({status: 'in-use', reason: 'main-raid'})
			expect(classify(member, {imported: null})).toMatchObject({status: 'in-use', reason: 'main-raid'})
		}
	})

	test('no ZFS disk is offered for clearing while the imported pools are unknown', () => {
		for (const label of ['tank', 'titan-data-gone', null]) {
			const zfs = disk({children: [partition({fstype: 'zfs_member', label})]})
			expect(classify(zfs, {imported: null})).toMatchObject({status: 'in-use', reason: 'unreadable'})
		}
		// Other disks are unaffected
		expect(classify(disk({children: [partition()]}), {imported: null})).toMatchObject({status: 'has-data'})
	})

	test('a blank disk is free', () => {
		expect(classify(disk())).toEqual({status: 'free', contents: []})
	})

	test('partitions and signatures are data that has to be cleared first', () => {
		expect(classify(disk({children: [partition()]}))).toEqual({
			status: 'has-data',
			contents: [{name: 'sdb1', fstype: 'ext4', label: 'Backup', size: 1_999_000_000_000}],
		})
		expect(classify(disk(), {signatures: ['gpt']})).toMatchObject({
			status: 'has-data',
			contents: [{name: 'sdb', fstype: 'gpt'}],
		})
		expect(classify(disk({fstype: 'linux_raid_member', label: 'nas:0'}))).toMatchObject({
			status: 'has-data',
			contents: [{name: 'sdb', fstype: 'linux_raid_member', label: 'nas:0'}],
		})
		// An exported pool from another system is only data
		expect(classify(disk({children: [partition({fstype: 'zfs_member', label: 'tank'})]}))).toMatchObject({
			status: 'has-data',
		})
	})

	test('what is left of a forgotten Titan pool can be cleared, even if ZFS imported it', () => {
		const leftover = disk({children: [partition({fstype: 'zfs_member', label: 'titan-data-gone'})]})
		expect(classify(leftover, {imported: ['titan-data-gone']})).toMatchObject({
			status: 'has-data',
			leftoverPool: 'titan-data-gone',
		})
	})

	test('disks in use elsewhere are left alone', () => {
		expect(classify(disk({children: [partition({mountpoints: ['/media/usb']})]}))).toMatchObject({
			status: 'in-use',
			reason: 'mounted',
		})
		expect(classify(disk({mountpoints: ['/mnt/disk']}))).toMatchObject({status: 'in-use', reason: 'mounted'})
		expect(classify(disk({children: [partition({holders: ['md0']})]}))).toMatchObject({
			status: 'in-use',
			reason: 'holders',
		})
		expect(classify(disk({holders: ['dm-0']}))).toMatchObject({status: 'in-use', reason: 'holders'})
		const imported = disk({children: [partition({fstype: 'zfs_member', label: 'tank'})]})
		expect(classify(imported, {imported: ['tank']})).toMatchObject({status: 'in-use', reason: 'imported-pool'})
		// A known Titan pool that is imported is never cleared, even from a disk that isn't its member
		const known = disk({children: [partition({fstype: 'zfs_member', label: 'titan-data-known'})]})
		expect(classify(known, {imported: ['titan-data-known']})).toMatchObject({
			status: 'in-use',
			reason: 'imported-pool',
		})
		for (const unreadable of [undefined, disk({ro: true}), disk({kname: 'sdc'}), disk({type: 'loop'})]) {
			expect(classify(unreadable)).toMatchObject({status: 'in-use', reason: 'unreadable'})
		}
	})
})

describe('prepareDiskRefusal()', () => {
	const base = {id: 'sata-WDC', device: 'sdb', name: 'WD Red', model: 'WDC WD20EFRX', serial: 'WD-123', size: 1}
	const entry = (extra: Partial<DiskEntry>) => ({...base, type: 'hdd', ...extra}) as DiskEntry

	test('only clears disks with data, confirmed by their serial', () => {
		const withData = entry({status: 'has-data', contents: []})
		expect(prepareDiskRefusal(withData, 'WD-123')).toBeUndefined()
		expect(prepareDiskRefusal(withData, ' WD-123 ')).toBeUndefined()
		expect(prepareDiskRefusal(withData, 'WD-12')).toBe('[data-pool-serial-mismatch]')
		expect(prepareDiskRefusal(withData, '')).toBe('[data-pool-serial-mismatch]')
		expect(prepareDiskRefusal({...withData, serial: ''}, '')).toBe('[data-pool-serial-mismatch]')
		// A disk without a real serial can't be confirmed
		for (const serial of ['Unknown', 'unknown', ' ']) {
			expect(prepareDiskRefusal({...withData, serial}, serial)).toBe('[data-pool-serial-mismatch]')
		}
	})

	test('never clears system drives, RAID members or disks in use', () => {
		for (const reason of ['system', 'main-raid', 'data-pool'] as const) {
			expect(prepareDiskRefusal(entry({status: 'excluded', reason}), 'WD-123')).toBe('[data-pool-disk-protected]')
		}
		for (const reason of ['mounted', 'holders', 'imported-pool', 'unreadable'] as const) {
			expect(prepareDiskRefusal(entry({status: 'in-use', reason, contents: []}), 'WD-123')).toBe(
				'[data-pool-disk-in-use]',
			)
		}
		expect(prepareDiskRefusal(undefined, 'WD-123')).toBe('[data-pool-disks-unavailable]')
	})
})

test('a failed attach only releases the new disk when the pool shows it missing', () => {
	const reserved = {id: 'p', name: 'Pool', layout: 'single' as const, devices: ['sata-a', 'sata-b']}
	// The status couldn't be read: the reservation stays for the next start to settle
	expect(settleFailedMirrorAddition(reserved, undefined)).toBeUndefined()
	expect(settleFailedMirrorAddition(reserved, {state: 'ONLINE', vdevs: {root, a: leaf('sata-a', 3)}})).toEqual({
		...reserved,
		devices: ['sata-a'],
	})
	const attached = {state: 'ONLINE', vdevs: {root, 'mirror-0': mirror, a: leaf('sata-a', 3), b: leaf('sata-b', 4)}}
	expect(settleFailedMirrorAddition(reserved, attached)).toEqual({...reserved, layout: 'mirror'})
	// While it is added, the new disk isn't shown as a failed member
	expect(addingDevice(reserved)).toBe('sata-b')
	expect(addingDevice({...reserved, layout: 'mirror'})).toBeUndefined()
	expect(addingDevice({...reserved, devices: ['sata-a']})).toBeUndefined()
})

describe('listDisks()', () => {
	const device = (id: string, extra: Partial<StorageDevice> = {}) =>
		({
			type: 'ssd',
			transport: 'sata',
			device: id.replace('sata-', 'sd'),
			id,
			name: id,
			model: 'Model',
			serial: `SERIAL-${id}`,
			size: 2_000_000_000_000,
			roundedSize: 2_000_000_000_000,
			smartStatus: 'healthy',
			isSystemDrive: false,
			...extra,
		}) as StorageDevice

	test("never inspects or offers the disks of a FailSafe main storage, stored as the RAID's device paths", async () => {
		// raid.devices and raid.accelerator.devices are stored as full paths, the live status as IDs
		const mainRaidDisks = mainRaidDiskIds(
			['/dev/disk/by-umbrel-id/sata-ssd1', '/dev/disk/by-umbrel-id/sata-ssd2'],
			['/dev/disk/by-umbrel-id/nvme-accel'],
			undefined,
			undefined,
		)
		expect(mainRaidDiskIds(undefined, undefined, ['sata-ssd1'], ['nvme-accel-part2'])).toEqual(
			new Set(['sata-ssd1', 'nvme-accel']),
		)
		// Inspecting a member would find a ZFS partition of a pool that may not be imported
		const inspect = vi.fn(
			async (): Promise<DiskInspection> => ({
				status: 'has-data',
				contents: [{name: 'sdx2', fstype: 'zfs_member', label: 'tank', size: 1}],
			}),
		)
		const entries = await listDisks({
			devices: [
				device('sata-boot', {isSystemDrive: true}),
				device('sata-ssd1'),
				device('sata-ssd2'),
				device('nvme-accel'),
				device('sata-pool'),
				device('sata-hdd'),
			],
			mainRaidDisks,
			poolDisks: new Set(['sata-pool']),
			inspect,
		})
		expect(
			entries.map(({id, status}) => [
				id,
				status,
				'reason' in entry(entries, id) ? entry(entries, id).reason : undefined,
			]),
		).toEqual([
			['sata-boot', 'excluded', 'system'],
			['sata-ssd1', 'excluded', 'main-raid'],
			['sata-ssd2', 'excluded', 'main-raid'],
			['nvme-accel', 'excluded', 'main-raid'],
			['sata-pool', 'excluded', 'data-pool'],
			['sata-hdd', 'has-data', undefined],
		])
		expect(inspect).toHaveBeenCalledOnce()
		expect(prepareDiskRefusal(entry(entries, 'sata-ssd1'), 'SERIAL-sata-ssd1')).toBe('[data-pool-disk-protected]')
	})

	test('a disk that fails to be inspected is in use', async () => {
		const [failed] = await listDisks({
			devices: [device('sata-hdd')],
			mainRaidDisks: new Set(),
			poolDisks: new Set(),
			inspect: async () => {
				throw new Error('EIO reading holders')
			},
		})
		expect(failed).toMatchObject({status: 'in-use', reason: 'unreadable'})
	})
})

function entry(entries: DiskEntry[], id: string) {
	return entries.find((candidate) => candidate.id === id) as DiskEntry & {reason?: string}
}
