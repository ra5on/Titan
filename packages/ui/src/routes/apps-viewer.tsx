import RFB from '@novnc/novnc'
import {useEffect, useRef, useState} from 'react'
import {useTranslation} from 'react-i18next'
import {useNavigate, useParams, useSearchParams} from 'react-router-dom'

import {writeLocalClipboard} from '@/features/machines/console-clipboard'
import {listenForViewerClipboard, type CopyResult} from '@/modules/app-viewer-clipboard'
import {trpcClient} from '@/trpc/trpc'
import {isMac} from '@/utils/misc'

export default function AppViewer() {
	const {t} = useTranslation()
	const {appId} = useParams()
	const [params] = useSearchParams()
	const appPath = params.get('path') ?? '/'
	const screen = useRef<HTMLDivElement>(null)
	const navigate = useNavigate()
	const [status, setStatus] = useState('Die App-Ansicht startet. Beim ersten Öffnen lädt Titan den Browser herunter.')
	// What the app copied, and whether a click still has to put it on this computer's clipboard
	const [copy, setCopy] = useState<CopyResult>()
	useEffect(() => {
		if (!copy?.copied) return
		const timer = setTimeout(() => setCopy(undefined), 2_000)
		return () => clearTimeout(timer)
	}, [copy])
	useEffect(() => {
		if (!appId) return
		let disposed = false
		let rfb: RFB | undefined
		let socket: WebSocket | undefined
		let stopClipboard: (() => void) | undefined
		async function connect() {
			const ticket = await trpcClient.user.createWebSocketTicket.mutate({target: 'viewer'})
			if (disposed || !screen.current) return
			const url = new URL('/apps/viewer', location.href)
			url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
			url.searchParams.set('app', appId!)
			url.searchParams.set('path', appPath)
			url.searchParams.set('ticket', ticket)
			socket = new WebSocket(url, ['binary'])
			socket.binaryType = 'arraybuffer'
			rfb = new RFB(screen.current, socket, {shared: true})
			rfb.scaleViewport = true
			stopClipboard = listenForViewerClipboard({rfb, element: screen.current, mac: isMac(), onCopy: setCopy})
			rfb.addEventListener('connect', () => setStatus(''))
			rfb.addEventListener('disconnect', () => {
				if (!disposed) setStatus('Die Verbindung zur App wurde beendet.')
			})
		}
		void connect().catch(() => {
			if (!disposed) setStatus('Die App-Ansicht konnte nicht gestartet werden.')
		})
		return () => {
			disposed = true
			stopClipboard?.()
			rfb?.disconnect()
			socket?.close()
		}
	}, [appId, appPath])
	return (
		<section
			aria-label={appId}
			className='fixed inset-3 z-50 flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-neutral-950 text-white shadow-2xl'
		>
			<header className='flex items-center justify-between border-b border-white/10 px-5 py-3'>
				<h1 className='text-16 font-semibold'>{appId}</h1>
				<button type='button' onClick={() => navigate('/')} className='rounded-md bg-white/10 px-3 py-1.5 text-13'>
					Schließen
				</button>
			</header>
			{status && (
				<p role='status' className='px-5 py-3 text-14'>
					{status}
				</p>
			)}
			<div ref={screen} className='min-h-0 flex-1' />
			{copy && (
				<div className='absolute bottom-4 left-1/2 -translate-x-1/2' aria-live='polite'>
					{copy.copied ? (
						<p className='rounded-full bg-black/70 px-4 py-2 text-13'>{t('app-viewer.copied')}</p>
					) : (
						<button
							type='button'
							className='rounded-full bg-black/70 px-4 py-2 text-13'
							onClick={() =>
								void writeLocalClipboard(copy.text).then((copied) => setCopy(copied ? {...copy, copied} : undefined))
							}
						>
							{t('app-viewer.click-to-copy')}
						</button>
					)}
				</div>
			)}
		</section>
	)
}
