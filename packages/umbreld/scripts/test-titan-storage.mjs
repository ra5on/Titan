import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {setTimeout as sleep} from 'node:timers/promises'

import {createTRPCProxyClient, httpBatchLink} from '@trpc/client'

const [phase, passwordFile, poolsFile] = process.argv.slice(2)
const url = 'http://127.0.0.1:18080/trpc'
// A dashboard token only works together with the browser session cookie that login sets
const cookies = new Map()
const fetchWithCookies = async (input, init = {}) => {
	const headers = new Headers(init.headers)
	if (cookies.size) headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '))
	const response = await fetch(input, {...init, headers})
	for (const cookie of response.headers.getSetCookie()) {
		const [pair] = cookie.split(';')
		const separator = pair.indexOf('=')
		if (separator > 0) cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim())
	}
	return response
}
const unauthenticated = createTRPCProxyClient({links: [httpBatchLink({url, fetch: fetchWithCookies})]})
const password = await readFile(passwordFile, 'utf8')

let token
for (let attempt = 0; !token && attempt < 120; attempt++) {
	try {
		token = await unauthenticated.user.login.mutate({password})
	} catch (error) {
		if (attempt === 119) throw error
		if (attempt % 12 === 0)
			console.error(`Waiting to sign in (${phase}): ${error.message} ${error.cause?.cause?.code ?? ''}`)
		await sleep(5000)
	}
}
const client = createTRPCProxyClient({
	links: [httpBatchLink({url, fetch: fetchWithCookies, headers: {authorization: `Bearer ${token}`}})],
})
const waitFor = async (check, message, attempts = 60) => {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const result = await check()
		if (result) return result
		await sleep(2000)
	}
	throw new Error(message)
}
const paths = (listing) => listing.files.map(({path}) => path)
// Titan powers off before its answer arrives, so a lost connection or no answer within a minute counts as
// done. The shell script then checks that the VM really stopped.
const shutdown = () =>
	Promise.race([
		client.system.shutdown.mutate().catch((error) => {
			const reason = `${error.message} ${error.cause?.message ?? ''} ${error.cause?.cause?.code ?? ''}`
			if (!/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|terminated|other side closed/i.test(reason)) throw error
		}),
		sleep(60_000),
	]).then(() => process.exit(0))

if (phase === 'shutdown') {
	await shutdown()
} else if (phase === 'create') {
	const devices = await client.hardware.dataPools.availableDevices.query()
	const disks = [1, 2, 3, 4].map((number) => {
		const disk = devices.find(({serial}) => serial === `TITANRAID${number}`)
		assert.ok(disk, `Test disk ${number} was not available for RAID`)
		return disk.id
	})
	const boot = (await client.hardware.internalStorage.getDevices.query()).find(({isSystemDrive}) => isSystemDrive)
	assert.ok(boot?.id)
	await assert.rejects(
		client.hardware.dataPools.create.mutate({
			name: 'Systemschutz',
			layout: 'mirror',
			devices: [boot.id, disks[0]],
			confirmed: true,
		}),
		/data-pool-disks-unavailable/,
	)
	await client.hardware.dataPools.create.mutate({
		name: 'VMs',
		layout: 'mirror',
		devices: [disks[0], disks[1]],
		confirmed: true,
	})
	await assert.rejects(
		client.hardware.dataPools.create.mutate({
			name: 'Doppelbelegung',
			layout: 'mirror',
			devices: [disks[0], disks[2]],
			confirmed: true,
		}),
		/data-pool-disks-unavailable/,
	)
	await client.hardware.dataPools.create.mutate({
		name: 'Dateien',
		layout: 'mirror',
		devices: [disks[2], disks[3]],
		confirmed: true,
	})
	const pools = await client.hardware.dataPools.list.query()
	assert.equal(pools.length, 2)
	assert.ok(pools.every(({mounted, health}) => mounted && health === 'ONLINE'))
	assert.deepEqual((await client.files.list.query({path: '/External'})).files.map(({name}) => name).sort(), [
		'Dateien',
		'VMs',
	])
	// The browser set Titan up in German (de-DE), so the home folders are named in German on disk
	const home = paths(await client.files.list.query({path: '/Home'}))
	for (const folder of ['/Home/Dokumente', '/Home/Fotos', '/Home/Videos', '/Home/Downloads']) {
		assert.ok(home.includes(folder), `${folder} is missing from /Home: ${home.join(', ')}`)
	}
	assert.ok(!home.includes('/Home/Documents') && !home.includes('/Home/Photos'), `English folders in /Home: ${home}`)
	await client.files.createDirectory.mutate({path: '/Home/titan-main-storage-test'})
	for (const pool of pools) await client.files.createDirectory.mutate({path: `${pool.path}/titan-pool-test`})
	const rotating = await client.hardware.hddStandby.list.query()
	const drive = rotating.find(({id}) => id === disks[0])
	assert.ok(drive)
	if (drive.state !== 'unsupported') {
		await client.hardware.hddStandby.set.mutate({devices: [drive.id], minutes: 10})
		assert.equal((await client.hardware.hddStandby.list.query()).find(({id}) => id === drive.id)?.minutes, 10)
	} else {
		await assert.rejects(
			client.hardware.hddStandby.set.mutate({devices: [drive.id], minutes: 10}),
			/hdd-standby-unsupported/,
		)
	}
	await writeFile(poolsFile, JSON.stringify(pools), {mode: 0o600})
	console.log('Created two independent mirrors and verified disk reservation, Files and HDD settings')
	await shutdown()
} else if (phase === 'degraded') {
	const originals = JSON.parse(await readFile(poolsFile, 'utf8'))
	const degraded = originals.find(({name}) => name === 'VMs')
	const offline = originals.find(({name}) => name === 'Dateien')
	let pools
	for (let attempt = 0; attempt < 30; attempt++) {
		pools = await client.hardware.dataPools.list.query()
		if (pools.some(({id, mounted}) => id === degraded.id && mounted)) break
		await sleep(2000)
	}
	assert.equal(pools.length, 2)
	const vms = pools.find(({id}) => id === degraded.id)
	assert.deepEqual(
		{...vms, used: 0, rebuildProgress: undefined},
		{
			...degraded,
			health: 'DEGRADED',
			used: 0,
			failedDevices: [degraded.devices[1]],
			rebuilding: false,
			rebuildProgress: undefined,
		},
	)
	assert.equal(pools.find(({id}) => id === offline.id)?.mounted, false)
	assert.ok(paths(await client.files.list.query({path: '/Home'})).includes('/Home/titan-main-storage-test'))
	assert.ok(paths(await client.files.list.query({path: degraded.path})).includes(`${degraded.path}/titan-pool-test`))
	await assert.rejects(
		client.files.createDirectory.mutate({path: `${offline.path}/must-not-fall-back`}),
		/data-pool-unavailable/,
	)
	await waitFor(
		async () => (await client.notifications.get.query()).includes(`titan-data-pool-issue:${degraded.id}`),
		'The degraded pool was not reported',
		15,
	)
	console.log('Rebooted with a degraded mirror and an absent pool. Main storage and the remaining mirror worked.')

	// Rebuild the degraded mirror on a new blank disk
	const spare = (await client.hardware.dataPools.availableDevices.query()).find(({serial}) => serial === 'TITANRAID5')
	assert.ok(spare, 'The blank replacement disk was not available')
	await client.hardware.dataPools.replaceDevice.mutate({id: degraded.id, device: spare.id, confirmed: true})
	const rebuilt = await waitFor(async () => {
		const pool = (await client.hardware.dataPools.list.query()).find(({id}) => id === degraded.id)
		return pool?.health === 'ONLINE' && !pool.rebuilding && pool
	}, 'The replaced mirror did not finish rebuilding')
	assert.deepEqual(rebuilt.devices, [degraded.devices[0], spare.id])
	assert.deepEqual(rebuilt.failedDevices, [])
	assert.ok(paths(await client.files.list.query({path: degraded.path})).includes(`${degraded.path}/titan-pool-test`))
	console.log('Replaced the missing disk and rebuilt the mirror')

	// Delete both pools. The present disks become free again, the absent pool is forgotten.
	await assert.rejects(
		client.hardware.dataPools.remove.mutate({id: degraded.id, name: 'Falsch', confirmed: true}),
		/data-pool-name-mismatch/,
	)
	await client.hardware.dataPools.remove.mutate({id: degraded.id, name: 'VMs', confirmed: true})
	await client.hardware.dataPools.remove.mutate({id: offline.id, name: 'Dateien', confirmed: true})
	assert.deepEqual(await client.hardware.dataPools.list.query(), [])
	await waitFor(
		async () => {
			const free = new Set((await client.hardware.dataPools.availableDevices.query()).map(({id}) => id))
			return free.has(degraded.devices[0]) && free.has(spare.id)
		},
		'The disks of the deleted pool did not become available again',
		15,
	)
	assert.ok(!(await client.files.list.query({path: '/External'})).files.some(({name}) => name === 'VMs'))
	console.log('Deleted a pool and freed its disks, and forgot the absent pool')
	await shutdown()
} else if (phase === 'leftover') {
	// The disks of the forgotten pool are back. They are offered for clearing, not for new pools.
	const originals = JSON.parse(await readFile(poolsFile, 'utf8'))
	const forgotten = originals.find(({name}) => name === 'Dateien')
	const leftovers = await waitFor(
		async () => {
			const disks = await client.hardware.dataPools.leftoverDisks.query()
			return forgotten.devices.every((id) => disks.some((disk) => disk.id === id)) && disks
		},
		'The disks of the forgotten pool were not offered for clearing',
		30,
	)
	assert.ok(leftovers.every(({pool}) => pool === `titan-data-${forgotten.id}`))
	const free = new Set((await client.hardware.dataPools.availableDevices.query()).map(({id}) => id))
	assert.ok(forgotten.devices.every((id) => !free.has(id)))
	// One disk through the leftover cleanup, the other through „Für Pools vorbereiten“ with its serial
	await client.hardware.dataPools.wipeLeftoverDisk.mutate({id: forgotten.devices[0], confirmed: true})
	const candidates = await client.hardware.dataPools.candidateDisks.query()
	const withData = candidates.find(({id}) => id === forgotten.devices[1])
	assert.equal(withData?.status, 'has-data', 'The disk with old pool data was not offered for preparing')
	const boot = (await client.hardware.internalStorage.getDevices.query()).find(({isSystemDrive}) => isSystemDrive)
	assert.ok(
		!candidates.some(({id, status}) => id === boot?.id && status === 'has-data'),
		'The system drive was offered',
	)
	await assert.rejects(
		client.hardware.dataPools.prepareDisk.mutate({id: forgotten.devices[1], serial: 'FALSCH', confirmed: true}),
	)
	await assert.rejects(
		client.hardware.dataPools.prepareDisk.mutate({id: boot.id, serial: boot.serial, confirmed: true}),
	)
	await client.hardware.dataPools.prepareDisk.mutate({id: withData.id, serial: withData.serial, confirmed: true})
	await waitFor(
		async () => {
			const available = new Set((await client.hardware.dataPools.availableDevices.query()).map(({id}) => id))
			return forgotten.devices.every((id) => available.has(id))
		},
		'The cleared disks did not become available',
		15,
	)
	assert.deepEqual(await client.hardware.dataPools.leftoverDisks.query(), [])
	console.log('Cleared the disks of a forgotten pool for reuse')

	// A pool on one disk becomes a mirror once a second disk is attached
	const [single, addition] = forgotten.devices
	await client.hardware.dataPools.create.mutate({name: 'Einzeln', layout: 'single', devices: [single], confirmed: true})
	const created = (await client.hardware.dataPools.list.query()).find(({name}) => name === 'Einzeln')
	assert.equal(created?.layout, 'single')
	await client.hardware.dataPools.addMirror.mutate({id: created.id, device: addition, confirmed: true})
	const mirrored = await waitFor(async () => {
		const pool = (await client.hardware.dataPools.list.query()).find(({id}) => id === created.id)
		return pool?.health === 'ONLINE' && !pool.rebuilding && pool
	}, 'The added mirror did not finish rebuilding')
	assert.equal(mirrored.layout, 'mirror')
	assert.deepEqual(mirrored.devices, [single, addition])
	await client.hardware.dataPools.remove.mutate({id: created.id, name: 'Einzeln', confirmed: true})
	console.log('Turned a single-disk pool into a mirror and deleted it')
} else {
	throw new Error('Invalid storage test phase')
}
