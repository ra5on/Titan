import {useId, useState} from 'react'
import {useTranslation} from 'react-i18next'
import {Link} from 'react-router-dom'

import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {formatFilesystemSize} from '@/features/files/utils/format-filesystem-size'
import {trpcReact, type RouterOutput} from '@/trpc/trpc'

const selectClass = 'min-h-10 w-full rounded-xl border border-white/15 bg-neutral-900 px-3 text-sm text-white'

export function TitanStorageOptions() {
	return (
		<div className='mt-6 grid gap-4 lg:grid-cols-2'>
			<DataPools />
			<HddStandby />
		</div>
	)
}

type Disk = RouterOutput['hardware']['dataPools']['candidateDisks'][number]

const driveLabel = ({name, serial, size}: {name: string; serial: string; size: number}) =>
	`${name} · ${serial} · ${formatFilesystemSize(size)}`

function DataPools() {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const pools = trpcReact.hardware.dataPools.list.useQuery(undefined, {refetchInterval: 15_000})
	const [adding, setAdding] = useState(false)
	const [name, setName] = useState('')
	const [selected, setSelected] = useState<string[]>([])
	const [confirmed, setConfirmed] = useState(false)
	const nameId = useId()
	const disks = trpcReact.hardware.dataPools.candidateDisks.useQuery(undefined, {enabled: adding})
	const reset = () => {
		setName('')
		setSelected([])
		setConfirmed(false)
	}
	const create = trpcReact.hardware.dataPools.create.useMutation({
		onSuccess: async () => {
			setAdding(false)
			reset()
			await Promise.all([
				utils.hardware.dataPools.invalidate(),
				utils.hardware.internalStorage.getDevices.invalidate(),
				utils.files.invalidate(),
			])
		},
	})
	const free = (disks.data ?? []).filter(({status}) => status === 'free')
	const withData = (disks.data ?? []).filter(({status}) => status === 'has-data')
	const inUse = (disks.data ?? []).filter(({status}) => status === 'in-use')
	const chosen = free.filter(({id}) => selected.includes(id))
	// One disk makes a pool without redundancy, two a mirror
	const layout = chosen.length === 1 ? 'single' : chosen.length === 2 ? 'mirror' : null
	const capacity = chosen.length ? Math.min(...chosen.map(({size}) => size)) : 0
	const canCreate = name.trim().length > 0 && layout !== null && confirmed && !create.isPending
	const toggle = (id: string) => {
		setSelected(selected.includes(id) ? selected.filter((other) => other !== id) : [...selected, id])
		setConfirmed(false)
	}

	return (
		<section className='flex min-w-0 flex-col gap-3 rounded-24 border border-white/10 bg-white/5 p-5'>
			<div className='flex flex-wrap items-center justify-between gap-3'>
				<h2 className='text-17 font-semibold'>{t('titan-storage.pools')}</h2>
				<Button
					type='button'
					variant='default'
					size='sm'
					onClick={() => {
						setAdding(!adding)
						reset()
						create.reset()
					}}
					disabled={create.isPending}
				>
					{adding ? t('cancel') : t('titan-storage.add-pool')}
				</Button>
			</div>
			{pools.isError && (
				<p role='alert' className='text-sm text-red-300'>
					{t('titan-storage.read-error')}
				</p>
			)}
			{pools.data?.length === 0 && <p className='text-sm text-white/60'>{t('titan-storage.no-pools')}</p>}
			{pools.data?.map((pool) => (
				<PoolCard key={pool.id} pool={pool} />
			))}
			{adding && (
				<form
					className='flex flex-col gap-3 border-t border-white/10 pt-3'
					onSubmit={(event) => {
						event.preventDefault()
						if (canCreate) create.mutate({name, layout, devices: chosen.map(({id}) => id), confirmed: true})
					}}
				>
					<h3 className='text-sm font-medium'>{t('titan-storage.choose-drives')}</h3>
					{disks.isPending && <p className='text-sm text-white/60'>{t('titan-storage.checking-drives')}</p>}
					{disks.isError && (
						<p role='alert' className='text-sm text-red-300'>
							{t('titan-storage.read-error')}
						</p>
					)}
					{disks.data && free.length === 0 && (
						<p className='text-sm text-white/60'>{t('titan-storage.requires-drive')}</p>
					)}
					{free.length > 0 && <p className='text-xs text-white/60'>{t('titan-storage.choose-drives-hint')}</p>}
					{free.map((disk) => (
						<label key={disk.id} className='flex items-start gap-2 text-sm'>
							<input
								className='mt-0.5 size-4 shrink-0'
								type='checkbox'
								checked={selected.includes(disk.id)}
								onChange={() => toggle(disk.id)}
								disabled={create.isPending || (!selected.includes(disk.id) && chosen.length >= 2)}
							/>
							<span className='min-w-0 break-words'>{driveLabel(disk)}</span>
						</label>
					))}
					{withData.length > 0 && <DisksWithData disks={withData} />}
					{inUse.length > 0 && (
						<div className='flex flex-col gap-1'>
							<h3 className='text-sm font-medium text-white/60'>{t('titan-storage.in-use-title')}</h3>
							{inUse.map((disk) => (
								<span key={disk.id} className='text-xs break-words text-white/40'>
									{driveLabel(disk)} · {disk.status === 'in-use' && t(`titan-storage.in-use.${disk.reason}`)}
								</span>
							))}
						</div>
					)}
					{layout && (
						<div
							className={`flex flex-col gap-1 rounded-xl border p-3 text-sm ${layout === 'single' ? 'border-amber-200/20 bg-amber-200/5 text-amber-100' : 'border-white/10'}`}
						>
							<span className='font-medium'>
								{layout === 'single' ? t('titan-storage.layout-single') : t('titan-storage.layout-mirror')}
							</span>
							<span className='text-xs opacity-80'>
								{t('titan-storage.usable-capacity', {size: formatFilesystemSize(capacity)})}
							</span>
							{layout === 'single' && <span className='text-xs'>{t('titan-storage.layout-single-warning')}</span>}
						</div>
					)}
					{layout && (
						<>
							<label className='text-sm' htmlFor={nameId}>
								{t('titan-storage.pool-name')}
							</label>
							<Input
								id={nameId}
								maxLength={48}
								value={name}
								onChange={(event) => setName(event.target.value)}
								disabled={create.isPending}
								required
							/>
							<label className='flex items-start gap-2 rounded-xl border border-amber-200/20 bg-amber-200/5 p-3 text-sm text-amber-100'>
								<input
									className='mt-0.5 size-4 shrink-0'
									type='checkbox'
									checked={confirmed}
									onChange={(event) => setConfirmed(event.target.checked)}
									disabled={create.isPending}
								/>
								{t('titan-storage.confirm-create')}
							</label>
							<Button type='submit' className='self-start' disabled={!canCreate}>
								{create.isPending ? t('titan-storage.creating-pool') : t('titan-storage.create-pool')}
							</Button>
						</>
					)}
					{create.isError && (
						<p role='alert' className='text-sm text-red-300'>
							{t('titan-storage.create-error')} {poolError(t, create.error.message)}
						</p>
					)}
				</form>
			)}
		</section>
	)
}

// Disks that hold partitions or data, such as from another system. Clearing one makes it free for pools.
function DisksWithData({disks}: {disks: Disk[]}) {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const [preparing, setPreparing] = useState<string | null>(null)
	const [serial, setSerial] = useState('')
	const serialId = useId()
	const prepare = trpcReact.hardware.dataPools.prepareDisk.useMutation({
		onSuccess: async () => {
			setPreparing(null)
			setSerial('')
			await Promise.all([utils.hardware.dataPools.invalidate(), utils.hardware.internalStorage.getDevices.invalidate()])
		},
	})

	return (
		<div className='flex flex-col gap-2 border-t border-white/10 pt-3'>
			<h3 className='text-sm font-medium'>{t('titan-storage.has-data-title')}</h3>
			<p className='text-xs text-white/60'>{t('titan-storage.has-data-description')}</p>
			{disks.map((disk) => (
				<div key={disk.id} className='flex flex-col gap-2 rounded-xl border border-white/10 px-3 py-3 text-sm'>
					<span className='break-words'>
						{disk.model || disk.name} · {disk.serial} · {formatFilesystemSize(disk.size)}
					</span>
					<span className='text-xs break-words text-white/55'>
						{disk.status === 'has-data' && disk.leftoverPool
							? t('titan-storage.leftover-pool')
							: disk.contents
									.map(({name, fstype, label, size}) =>
										[name, fstype, label, formatFilesystemSize(size)].filter(Boolean).join(' · '),
									)
									.join(', ')}
					</span>
					{preparing === disk.id ? (
						<form
							className='flex flex-col gap-2'
							onSubmit={(event) => {
								event.preventDefault()
								if (serial.trim() === disk.serial.trim()) prepare.mutate({id: disk.id, serial, confirmed: true})
							}}
						>
							<p className='rounded-xl border border-red-300/25 bg-red-300/5 p-3 text-sm text-red-100'>
								{t('titan-storage.prepare-warning')}
							</p>
							<label className='text-sm' htmlFor={serialId}>
								{t('titan-storage.prepare-type-serial', {serial: disk.serial})}
							</label>
							<Input
								id={serialId}
								autoComplete='off'
								value={serial}
								onChange={(event) => setSerial(event.target.value)}
								disabled={prepare.isPending}
							/>
							<div className='flex flex-wrap gap-2'>
								<Button
									type='submit'
									variant='destructive'
									disabled={!disk.serial.trim() || serial.trim() !== disk.serial.trim() || prepare.isPending}
								>
									{prepare.isPending ? t('titan-storage.preparing') : t('titan-storage.prepare-confirm')}
								</Button>
								<Button type='button' onClick={() => setPreparing(null)} disabled={prepare.isPending}>
									{t('cancel')}
								</Button>
							</div>
						</form>
					) : (
						<Button
							type='button'
							size='sm'
							className='self-start'
							text='destructive'
							onClick={() => {
								prepare.reset()
								setSerial('')
								setPreparing(disk.id)
							}}
							disabled={prepare.isPending}
						>
							{t('titan-storage.prepare')}
						</Button>
					)}
				</div>
			))}
			{prepare.isError && (
				<p role='alert' className='text-sm text-red-300'>
					{poolError(t, prepare.error.message)}
				</p>
			)}
		</div>
	)
}

type Pool = RouterOutput['hardware']['dataPools']['list'][number]

// Known server errors, shown in plain words. Others keep their message.
function poolError(t: (key: string, options?: Record<string, string>) => string, message: string) {
	const match = message.match(/^\[(data-pool-[a-z-]+)\]\s*(.*)$/)
	const known = [
		'data-pool-used-by-machine',
		'data-pool-used-by-app',
		'data-pool-name-mismatch',
		'data-pool-disks-unavailable',
		'data-pool-rebuild-in-progress',
		'data-pool-not-degraded',
		'data-pool-unavailable',
		'data-pool-disk-too-small',
		'data-pool-serial-mismatch',
		'data-pool-disk-in-use',
		'data-pool-disk-protected',
		'data-pool-not-single',
		'data-pool-layout-invalid',
	]
	if (!match || !known.includes(match[1])) return message
	return t(`titan-storage.error.${match[1].slice('data-pool-'.length)}`, {names: match[2]})
}

function PoolCard({pool}: {pool: Pool}) {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const [action, setAction] = useState<'replace' | 'mirror' | 'remove' | null>(null)
	const [device, setDevice] = useState('')
	const [confirmed, setConfirmed] = useState(false)
	const [typedName, setTypedName] = useState('')
	const nameId = useId()
	const refresh = () =>
		Promise.all([
			utils.hardware.dataPools.invalidate(),
			utils.hardware.internalStorage.getDevices.invalidate(),
			utils.files.invalidate(),
		])
	const close = () => {
		setAction(null)
		setDevice('')
		setConfirmed(false)
		setTypedName('')
	}
	const drives = trpcReact.hardware.dataPools.availableDevices.useQuery(undefined, {
		enabled: action === 'replace' || action === 'mirror',
	})
	const replace = trpcReact.hardware.dataPools.replaceDevice.useMutation({
		onSuccess: async () => {
			close()
			await refresh()
		},
	})
	const addMirror = trpcReact.hardware.dataPools.addMirror.useMutation({
		onSuccess: async () => {
			close()
			await refresh()
		},
	})
	const remove = trpcReact.hardware.dataPools.remove.useMutation({
		onSuccess: async () => {
			close()
			await refresh()
		},
	})
	const busy = replace.isPending || addMirror.isPending || remove.isPending
	const canReplace =
		pool.layout === 'mirror' &&
		pool.mounted &&
		pool.health === 'DEGRADED' &&
		pool.failedDevices.length === 1 &&
		!pool.rebuilding
	const canAddMirror = pool.layout === 'single' && pool.mounted && pool.health === 'ONLINE' && !pool.rebuilding
	const error = replace.error ?? addMirror.error ?? remove.error
	// A new mirror rebuilds onto its disk, a replacement onto the failed member's
	const swap = action === 'mirror' ? addMirror : replace

	return (
		<div className='flex flex-col gap-2 rounded-xl border border-white/10 px-3 py-3 text-sm'>
			<div className='flex flex-wrap items-center justify-between gap-2'>
				<span className='min-w-0 font-medium break-words'>{pool.name}</span>
				<span className={pool.mounted && pool.health === 'ONLINE' ? 'text-green-300' : 'text-amber-200'}>
					{pool.rebuilding
						? t('titan-storage.pool-rebuilding')
						: !pool.mounted
							? t('titan-storage.pool-unavailable')
							: pool.health === 'ONLINE'
								? t('titan-storage.pool-online')
								: pool.health === 'DEGRADED'
									? t('titan-storage.pool-degraded')
									: pool.health}
				</span>
			</div>
			<span className='text-xs text-white/55'>
				{pool.layout === 'single' ? t('titan-storage.layout-label-single') : t('titan-storage.layout-label-mirror')}
				{pool.size > 0 ? ` · ${formatFilesystemSize(pool.used)} / ${formatFilesystemSize(pool.size)}` : ''}
			</span>
			{pool.devices.map((id) => (
				<span
					key={id}
					className={`text-xs break-all ${pool.failedDevices.includes(id) ? 'text-amber-200' : 'text-white/55'}`}
				>
					{id}
					{pool.failedDevices.includes(id) && pool.mounted ? ` · ${t('titan-storage.drive-failed')}` : ''}
					{pool.addingDevice === id ? ` · ${t('titan-storage.drive-adding')}` : ''}
				</span>
			))}
			{pool.rebuilding && (
				<div className='flex flex-col gap-1' aria-live='polite'>
					<span className='text-xs text-white/70'>
						{pool.rebuildProgress === undefined
							? t('titan-storage.rebuild-starting')
							: t('titan-storage.rebuild-progress', {progress: pool.rebuildProgress})}
					</span>
					<div
						className='h-1.5 overflow-hidden rounded-full bg-white/10'
						role='progressbar'
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={pool.rebuildProgress ?? 0}
						aria-label={t('titan-storage.pool-rebuilding')}
					>
						<div className='h-full bg-amber-200' style={{width: `${pool.rebuildProgress ?? 0}%`}} />
					</div>
				</div>
			)}
			<div className='flex flex-wrap items-center gap-3'>
				{pool.mounted && (
					<Link className='text-sm underline underline-offset-4' to={`/files${pool.path}`}>
						{t('titan-storage.open-pool')}
					</Link>
				)}
				{canReplace && action !== 'replace' && (
					<Button type='button' size='sm' variant='primary' onClick={() => setAction('replace')} disabled={busy}>
						{t('titan-storage.replace-drive')}
					</Button>
				)}
				{canAddMirror && action !== 'mirror' && (
					<Button type='button' size='sm' variant='default' onClick={() => setAction('mirror')} disabled={busy}>
						{t('titan-storage.add-mirror')}
					</Button>
				)}
				{action !== 'remove' && (
					<Button
						type='button'
						size='sm'
						variant='default'
						text='destructive'
						onClick={() => setAction('remove')}
						disabled={busy}
					>
						{t('titan-storage.delete-pool')}
					</Button>
				)}
			</div>
			{(action === 'replace' || action === 'mirror') && (
				<form
					className='flex flex-col gap-3 border-t border-white/10 pt-3'
					onSubmit={(event) => {
						event.preventDefault()
						if (device && confirmed) swap.mutate({id: pool.id, device, confirmed: true})
					}}
				>
					<p className='text-sm text-white/70'>
						{action === 'mirror' ? t('titan-storage.add-mirror-description') : t('titan-storage.replace-description')}
					</p>
					{drives.isPending && <p className='text-sm text-white/60'>{t('titan-storage.checking-drives')}</p>}
					{drives.data?.length === 0 && (
						<p className='text-sm text-white/60'>
							{action === 'mirror' ? t('titan-storage.no-mirror-drive') : t('titan-storage.no-replacement')}
						</p>
					)}
					{(drives.data?.length ?? 0) > 0 && (
						<>
							<label className='flex flex-col gap-1 text-sm'>
								{action === 'mirror' ? t('titan-storage.mirror-drive') : t('titan-storage.replacement-drive')}
								<select
									className={selectClass}
									value={device}
									onChange={(event) => {
										setDevice(event.target.value)
										setConfirmed(false)
									}}
									disabled={busy}
									required
								>
									<option value=''>{t('titan-storage.choose-drive')}</option>
									{drives.data?.map((drive) => (
										<option key={drive.id} value={drive.id}>
											{drive.name} · {drive.serial} · {formatFilesystemSize(drive.size)}
										</option>
									))}
								</select>
							</label>
							<label className='flex items-start gap-2 rounded-xl border border-amber-200/20 bg-amber-200/5 p-3 text-sm text-amber-100'>
								<input
									className='mt-0.5 size-4 shrink-0'
									type='checkbox'
									checked={confirmed}
									onChange={(event) => setConfirmed(event.target.checked)}
									disabled={busy}
								/>
								{action === 'mirror' ? t('titan-storage.confirm-add-mirror') : t('titan-storage.confirm-replace')}
							</label>
						</>
					)}
					<div className='flex flex-wrap gap-2'>
						<Button type='submit' variant='primary' disabled={!device || !confirmed || busy}>
							{swap.isPending
								? t('titan-storage.replacing-drive')
								: action === 'mirror'
									? t('titan-storage.add-mirror')
									: t('titan-storage.start-rebuild')}
						</Button>
						<Button type='button' onClick={close} disabled={busy}>
							{t('cancel')}
						</Button>
					</div>
				</form>
			)}
			{action === 'remove' && (
				<form
					className='flex flex-col gap-3 border-t border-white/10 pt-3'
					onSubmit={(event) => {
						event.preventDefault()
						if (typedName.trim() === pool.name) remove.mutate({id: pool.id, name: typedName, confirmed: true})
					}}
				>
					<p className='rounded-xl border border-red-300/25 bg-red-300/5 p-3 text-sm text-red-100'>
						{pool.mounted || pool.health !== 'UNAVAILABLE'
							? t('titan-storage.delete-warning')
							: t('titan-storage.forget-warning')}
					</p>
					<label className='text-sm' htmlFor={nameId}>
						{t('titan-storage.delete-type-name', {name: pool.name})}
					</label>
					<Input
						id={nameId}
						autoComplete='off'
						value={typedName}
						onChange={(event) => setTypedName(event.target.value)}
						disabled={busy}
					/>
					<div className='flex flex-wrap gap-2'>
						<Button type='submit' variant='destructive' disabled={typedName.trim() !== pool.name || busy}>
							{remove.isPending ? t('titan-storage.deleting-pool') : t('titan-storage.delete-pool-confirm')}
						</Button>
						<Button type='button' onClick={close} disabled={busy}>
							{t('cancel')}
						</Button>
					</div>
				</form>
			)}
			{error && (
				<p role='alert' className='text-sm text-red-300'>
					{poolError(t, error.message)}
				</p>
			)}
		</div>
	)
}

function HddStandby() {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const drives = trpcReact.hardware.hddStandby.list.useQuery(undefined, {refetchInterval: 15_000})
	const save = trpcReact.hardware.hddStandby.set.useMutation({
		onSuccess: () => utils.hardware.hddStandby.list.invalidate(),
	})

	return (
		<section className='flex min-w-0 flex-col gap-3 rounded-24 border border-white/10 bg-white/5 p-5'>
			<h2 className='text-17 font-semibold'>{t('titan-storage.standby')}</h2>
			<p className='text-sm text-white/60'>{t('titan-storage.standby-description')}</p>
			{drives.isError && (
				<p role='alert' className='text-sm text-red-300'>
					{t('titan-storage.read-error')}
				</p>
			)}
			{drives.data?.length === 0 && <p className='text-sm text-white/55'>{t('titan-storage.no-hdds')}</p>}
			{drives.data?.map((drive) => (
				<label
					className='flex flex-col gap-2 rounded-xl border border-white/10 p-3 text-sm sm:flex-row sm:items-center'
					key={drive.id}
				>
					<div className='min-w-0 flex-1'>
						<p className='break-words'>
							{drive.name} <span className='text-xs text-white/55'>{drive.serial}</span>
						</p>
						<p className='text-xs text-white/60' aria-live='polite'>
							{drive.state === 'active'
								? t('titan-storage.hdd-active')
								: drive.state === 'standby'
									? t('titan-storage.hdd-sleeping')
									: t('titan-storage.hdd-unsupported')}
						</p>
					</div>
					<select
						className={`${selectClass} sm:w-36`}
						aria-label={t('titan-storage.hdd-delay', {drive: drive.name})}
						value={drive.minutes}
						disabled={drive.state === 'unsupported' || save.isPending}
						onChange={(event) => save.mutate({devices: [drive.id], minutes: Number(event.target.value)})}
					>
						<option value={0}>{t('titan-storage.standby-off')}</option>
						{[10, 20, 30, 60, 120].map((minutes) => (
							<option key={minutes} value={minutes}>
								{t('titan-storage.standby-minutes', {minutes})}
							</option>
						))}
					</select>
				</label>
			))}
			{save.isError && (
				<p role='alert' className='text-sm text-red-300'>
					{t('titan-storage.standby-error')}
				</p>
			)}
		</section>
	)
}
