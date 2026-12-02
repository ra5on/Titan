import type RFB from '@novnc/novnc'

import {sendClipboardShortcut, USER_COPY_WINDOW_MS, writeLocalClipboard} from '@/features/machines/console-clipboard'

// Keys the app window handles itself before noVNC forwards them
const SHORTCUT_KEYS = new Set(['a', 'c', 'v', 'x', 'z'])

export type ViewerShortcut = {paste: boolean; fromCommand: boolean}

// The app runs in Chromium on Linux, which knows Ctrl shortcuts only. On a Mac, ⌘A, ⌘C, ⌘V, ⌘X and ⌘Z (and
// their ⇧ forms) become Ctrl shortcuts, or ⌘ would arrive as the Super key. Ctrl shortcuts reach the app as
// they are, except paste: it has to wait until the local clipboard reached the app.
export function viewerShortcut(
	event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>,
	{mac}: {mac: boolean},
): ViewerShortcut | undefined {
	const key = event.key.toLowerCase()
	if (event.altKey || !SHORTCUT_KEYS.has(key)) return
	if (mac && event.metaKey && !event.ctrlKey) return {paste: key === 'v', fromCommand: true}
	if (!event.metaKey && event.ctrlKey && key === 'v') return {paste: true, fromCommand: false}
}

export type CopyResult = {text: string; copied: boolean}

// Carries the clipboard between this computer and the app window. Titan is usually reached over plain HTTP,
// where a page can't read the clipboard, so a paste shortcut is held back until the browser's `paste` event
// hands over the local clipboard, which goes to the app before the shortcut does. Text the app copies is
// written to the local clipboard, which over HTTP needs a recent keypress or click: when that fails,
// onCopy reports it so a click can finish the copy.
export function listenForViewerClipboard({
	rfb,
	element,
	mac,
	onCopy,
}: {
	rfb: Pick<RFB, 'sendKey' | 'clipboardPasteFrom' | 'addEventListener' | 'removeEventListener'>
	// Where noVNC hears the keyboard
	element: HTMLElement
	mac: boolean
	onCopy: (result: CopyResult) => void
}) {
	// When the user last pressed a copy or cut shortcut, which the app's copy has to follow
	let lastCopyAt = -Infinity
	let pastedText: string | undefined
	let pending: {event: KeyboardEvent; shortcut: ViewerShortcut} | undefined
	let fallback: ReturnType<typeof setTimeout> | undefined

	const finishPaste = (text?: string) => {
		clearTimeout(fallback)
		const paste = pending
		pending = undefined
		if (!paste) return
		if (text) {
			pastedText = text
			rfb.clipboardPasteFrom(text)
		}
		sendClipboardShortcut(rfb as RFB, paste.event, {action: 'paste', fromCommand: paste.shortcut.fromCommand})
	}
	const onKeyDown = (event: KeyboardEvent) => {
		if ((event.ctrlKey || event.metaKey) && !event.altKey && ['c', 'x'].includes(event.key.toLowerCase())) {
			lastCopyAt = performance.now()
		}
		const shortcut = viewerShortcut(event, {mac})
		if (!shortcut) return
		// Keep noVNC from forwarding the key; it's replayed below
		event.stopImmediatePropagation()
		if (!shortcut.paste) {
			event.preventDefault()
			sendClipboardShortcut(rfb as RFB, event, {action: 'copy', fromCommand: true})
			return
		}
		// Without a preventDefault the browser fires `paste` with the local clipboard, even over plain HTTP.
		// The app gets the shortcut once its clipboard holds that text, or anyway if no paste comes.
		// A paste still waiting for its text goes first, so neither is lost
		if (pending) finishPaste()
		pending = {event, shortcut}
		fallback = setTimeout(() => finishPaste(), 100)
	}
	const onPaste = (event: ClipboardEvent) => {
		if (!pending) return
		event.preventDefault()
		finishPaste(event.clipboardData?.getData('text/plain'))
	}
	const onAppCopy = (event: Event) => {
		const {text} = (event as CustomEvent<{text: string}>).detail
		// The app's clipboard arrives as the window connects and echoes what was pasted into it. Only what the
		// user just copied or cut with a shortcut belongs on this computer.
		if (text === pastedText || performance.now() - lastCopyAt > USER_COPY_WINDOW_MS) return
		void writeLocalClipboard(text).then((copied) => onCopy({text, copied}))
	}

	element.addEventListener('keydown', onKeyDown, true)
	document.addEventListener('paste', onPaste, true)
	rfb.addEventListener('clipboard', onAppCopy)
	return () => {
		clearTimeout(fallback)
		element.removeEventListener('keydown', onKeyDown, true)
		document.removeEventListener('paste', onPaste, true)
		rfb.removeEventListener('clipboard', onAppCopy)
	}
}
