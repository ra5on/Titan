import {expect, test} from 'vitest'

import {dataPoolIssue, describeMirror, isScrubDue, scrubInterval, type ZpoolPoolStatus} from './data-pools.ts'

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
