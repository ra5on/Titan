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

function DataPools() {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const pools = trpcReact.hardware.dataPools.list.useQuery(undefined, {refetchInterval: 15_000})
	const [adding, setAdding] = useState(false)
	const [name, setName] = useState('')
	const [first, setFirst] = useState('')
	const [second, setSecond] = useState('')
	const [confirmed, setConfirmed] = useState(false)
	const nameId = useId()
	const drives = trpcReact.hardware.dataPools.availableDevices.useQuery(undefined, {enabled: adding})
	const create = trpcReact.hardware.dataPools.create.useMutation({
		onSuccess: async () => {
			setAdding(false)
			setName('')
			setFirst('')
			setSecond('')
			setConfirmed(false)
			await Promise.all([
				utils.hardware.dataPools.invalidate(),
				utils.hardware.internalStorage.getDevices.invalidate(),
				utils.files.invalidate(),
			])
		},
	})
	const selected = (drives.data ?? []).filter(({id}) => id === first || id === second)
	const canCreate = name.trim().length > 0 && selected.length === 2 && confirmed && !create.isPending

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
						setConfirmed(false)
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
			<LeftoverDisks />
			{adding && (
				<form
					className='flex flex-col gap-3 border-t border-white/10 pt-3'
					onSubmit={(event) => {
						event.preventDefault()
						if (canCreate) create.mutate({name, devices: [first, second], confirmed: true})
					}}
				>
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
					{drives.isPending && <p className='text-sm text-white/60'>{t('titan-storage.checking-drives')}</p>}
					{drives.isError && (
						<p role='alert' className='text-sm text-red-300'>
							{t('titan-storage.read-error')}
						</p>
					)}
					{drives.data && drives.data.length < 2 && (
						<p className='text-sm text-white/60'>{t('titan-storage.requires-two-drives')}</p>
					)}
					{(drives.data?.length ?? 0) >= 2 && (
						<>
							{[
								{label: t('titan-storage.drive-one'), value: first, other: second, set: setFirst},
								{label: t('titan-storage.drive-two'), value: second, other: first, set: setSecond},
							].map(({label, value, other, set}) => (
								<label key={label} className='flex flex-col gap-1 text-sm'>
									{label}
									<select
										className={selectClass}
										value={value}
										onChange={(event) => {
											set(event.target.value)
											setConfirmed(false)
										}}
										disabled={create.isPending}
										required
									>
										<option value=''>{t('titan-storage.choose-drive')}</option>
										{drives.data?.map((drive) => (
											<option key={drive.id} value={drive.id} disabled={drive.id === other}>
												{drive.name} · {drive.serial} · {formatFilesystemSize(drive.size)}
											</option>
										))}
									</select>
								</label>
							))}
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
							{t('titan-storage.create-error')} {create.error.message}
						</p>
					)}
				</form>
			)}
		</section>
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
	]
	if (!match || !known.includes(match[1])) return message
	return t(`titan-storage.error.${match[1].slice('data-pool-'.length)}`, {names: match[2]})
}

function PoolCard({pool}: {pool: Pool}) {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const [action, setAction] = useState<'replace' | 'remove' | null>(null)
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
	const drives = trpcReact.hardware.dataPools.availableDevices.useQuery(undefined, {enabled: action === 'replace'})
	const replace = trpcReact.hardware.dataPools.replaceDevice.useMutation({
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
	const busy = replace.isPending || remove.isPending
	const canReplace = pool.mounted && pool.health === 'DEGRADED' && pool.failedDevices.length === 1 && !pool.rebuilding
	const error = replace.error ?? remove.error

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
				RAID 1{pool.size > 0 ? ` · ${formatFilesystemSize(pool.used)} / ${formatFilesystemSize(pool.size)}` : ''}
			</span>
			{pool.devices.map((id) => (
				<span
					key={id}
					className={`text-xs break-all ${pool.failedDevices.includes(id) ? 'text-amber-200' : 'text-white/55'}`}
				>
					{id}
					{pool.failedDevices.includes(id) && pool.mounted ? ` · ${t('titan-storage.drive-failed')}` : ''}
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
			{action === 'replace' && (
				<form
					className='flex flex-col gap-3 border-t border-white/10 pt-3'
					onSubmit={(event) => {
						event.preventDefault()
						if (device && confirmed) replace.mutate({id: pool.id, device, confirmed: true})
					}}
				>
					<p className='text-sm text-white/70'>{t('titan-storage.replace-description')}</p>
					{drives.isPending && <p className='text-sm text-white/60'>{t('titan-storage.checking-drives')}</p>}
					{drives.data?.length === 0 && <p className='text-sm text-white/60'>{t('titan-storage.no-replacement')}</p>}
					{(drives.data?.length ?? 0) > 0 && (
						<>
							<label className='flex flex-col gap-1 text-sm'>
								{t('titan-storage.replacement-drive')}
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
								{t('titan-storage.confirm-replace')}
							</label>
						</>
					)}
					<div className='flex flex-wrap gap-2'>
						<Button type='submit' variant='primary' disabled={!device || !confirmed || busy}>
							{replace.isPending ? t('titan-storage.replacing-drive') : t('titan-storage.start-rebuild')}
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

// Disks that still carry a forgotten pool. Clearing them makes them available again.
function LeftoverDisks() {
	const {t} = useTranslation()
	const utils = trpcReact.useUtils()
	const disks = trpcReact.hardware.dataPools.leftoverDisks.useQuery()
	const [confirming, setConfirming] = useState<string | null>(null)
	const wipe = trpcReact.hardware.dataPools.wipeLeftoverDisk.useMutation({
		onSuccess: async () => {
			setConfirming(null)
			await Promise.all([utils.hardware.dataPools.invalidate(), utils.hardware.internalStorage.getDevices.invalidate()])
		},
	})
	if (!disks.data?.length) return null

	return (
		<div className='flex flex-col gap-2 border-t border-white/10 pt-3'>
			<h3 className='text-sm font-medium'>{t('titan-storage.leftover-title')}</h3>
			<p className='text-xs text-white/60'>{t('titan-storage.leftover-description')}</p>
			{disks.data.map((disk) => (
				<div key={disk.id} className='flex flex-col gap-2 rounded-xl border border-white/10 px-3 py-3 text-sm'>
					<span className='break-words'>
						{disk.name} · {disk.serial} · {formatFilesystemSize(disk.size)}
					</span>
					{confirming === disk.id ? (
						<div className='flex flex-col gap-2'>
							<p className='rounded-xl border border-red-300/25 bg-red-300/5 p-3 text-sm text-red-100'>
								{t('titan-storage.leftover-warning')}
							</p>
							<div className='flex flex-wrap gap-2'>
								<Button
									type='button'
									variant='destructive'
									disabled={wipe.isPending}
									onClick={() => wipe.mutate({id: disk.id, confirmed: true})}
								>
									{wipe.isPending ? t('titan-storage.leftover-clearing') : t('titan-storage.leftover-confirm')}
								</Button>
								<Button type='button' onClick={() => setConfirming(null)} disabled={wipe.isPending}>
									{t('cancel')}
								</Button>
							</div>
						</div>
					) : (
						<Button
							type='button'
							size='sm'
							className='self-start'
							text='destructive'
							onClick={() => {
								wipe.reset()
								setConfirming(disk.id)
							}}
						>
							{t('titan-storage.leftover-clear')}
						</Button>
					)}
				</div>
			))}
			{wipe.isError && (
				<p role='alert' className='text-sm text-red-300'>
					{poolError(t, wipe.error.message)}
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
