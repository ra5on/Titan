// @vitest-environment jsdom

import {afterEach, expect, test, vi} from 'vitest'

import {listenForViewerClipboard, viewerShortcut} from './app-viewer-clipboard'

const XK_CONTROL_L = 0xffe3
const XK_SUPER_L = 0xffeb
const XK_SUPER_R = 0xffec

afterEach(() => vi.useRealTimers())

test('maps ⌘ shortcuts to Ctrl on a Mac and holds back pastes everywhere', () => {
	for (const key of ['a', 'c', 'x', 'z']) {
		expect(viewerShortcut({key, metaKey: true, ctrlKey: false, altKey: false}, {mac: true})).toEqual({
			paste: false,
			fromCommand: true,
		})
		// Ctrl shortcuts already are what the app's Chromium expects
		expect(viewerShortcut({key, metaKey: false, ctrlKey: true, altKey: false}, {mac: false})).toBeUndefined()
	}
	expect(viewerShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: false}, {mac: true})).toEqual({
		paste: true,
		fromCommand: true,
	})
	expect(viewerShortcut({key: 'V', metaKey: false, ctrlKey: true, altKey: false}, {mac: false})).toEqual({
		paste: true,
		fromCommand: false,
	})
	expect(viewerShortcut({key: 'v', metaKey: false, ctrlKey: false, altKey: false}, {mac: false})).toBeUndefined()
	expect(viewerShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: true}, {mac: true})).toBeUndefined()
	expect(viewerShortcut({key: 'b', metaKey: true, ctrlKey: false, altKey: false}, {mac: true})).toBeUndefined()
})

function viewer({mac = false} = {}) {
	const keys: Array<[number, string | null, boolean | undefined]> = []
	const pasted: string[] = []
	const copies: Array<{text: string; copied: boolean}> = []
	const target = new EventTarget()
	const rfb = {
		sendKey: (keysym: number, code: string | null, down?: boolean) => void keys.push([keysym, code, down]),
		clipboardPasteFrom: (text: string) => void pasted.push(text),
		addEventListener: target.addEventListener.bind(target),
		removeEventListener: target.removeEventListener.bind(target),
	}
	const element = document.createElement('div')
	document.body.append(element)
	const stop = listenForViewerClipboard({rfb: rfb as never, element, mac, onCopy: (copy) => void copies.push(copy)})
	const press = (init: KeyboardEventInit) => {
		const event = new KeyboardEvent('keydown', {...init, bubbles: true, cancelable: true})
		element.dispatchEvent(event)
		return event
	}
	const paste = (text: string) => {
		const event = new Event('paste', {bubbles: true, cancelable: true}) as ClipboardEvent
		Object.defineProperty(event, 'clipboardData', {value: {getData: () => text}})
		element.dispatchEvent(event)
	}
	const appCopies = (text: string) => target.dispatchEvent(new CustomEvent('clipboard', {detail: {text}}))
	return {keys, pasted, copies, press, paste, appCopies, stop}
}

test('pastes the local clipboard into the app before the paste shortcut', () => {
	const {keys, pasted, press, paste, stop} = viewer()
	const event = press({key: 'v', code: 'KeyV', ctrlKey: true})
	// The browser still fires its paste, but noVNC doesn't get the key
	expect(event.defaultPrevented).toBe(false)
	expect(keys).toEqual([])
	paste('tunnel-token')
	expect(pasted).toEqual(['tunnel-token'])
	// Ctrl was forwarded by noVNC as it went down, so only V follows
	expect(keys).toEqual([['v'.charCodeAt(0), 'KeyV', undefined]])
	stop()
})

test('a Mac paste and copy reach the app as Ctrl shortcuts', () => {
	const {keys, pasted, press, paste, stop} = viewer({mac: true})
	press({key: 'v', code: 'KeyV', metaKey: true})
	paste('secret')
	expect(pasted).toEqual(['secret'])
	const ctrlV = [
		[XK_CONTROL_L, 'ControlLeft', true],
		[XK_SUPER_L, 'MetaLeft', false],
		[XK_SUPER_R, 'MetaRight', false],
		['v'.charCodeAt(0), 'KeyV', undefined],
		[XK_CONTROL_L, 'ControlLeft', false],
	]
	expect(keys).toEqual(ctrlV)
	keys.length = 0
	const event = press({key: 'a', code: 'KeyA', metaKey: true})
	expect(event.defaultPrevented).toBe(true)
	expect(keys[3]).toEqual(['a'.charCodeAt(0), 'KeyA', undefined])
	stop()
})

test('sends the shortcut anyway when no paste comes', () => {
	vi.useFakeTimers()
	const {keys, pasted, press, stop} = viewer()
	press({key: 'v', code: 'KeyV', ctrlKey: true})
	vi.advanceTimersByTime(100)
	expect(pasted).toEqual([])
	expect(keys).toEqual([['v'.charCodeAt(0), 'KeyV', undefined]])
	stop()
})

test("copies what the user copied in the app, but not the app's echo of a paste", async () => {
	vi.stubGlobal('navigator', {clipboard: {writeText: vi.fn(async () => {})}})
	const {copies, press, paste, appCopies, stop} = viewer()
	// Nothing the user did: the app announcing its clipboard as it connects
	appCopies('stale')
	press({key: 'v', code: 'KeyV', ctrlKey: true})
	paste('pasted')
	appCopies('pasted')
	// Other keys don't let the app's clipboard through
	press({key: 'a', code: 'KeyA'})
	appCopies('typed')
	press({key: 'c', code: 'KeyC', ctrlKey: true})
	appCopies('copied in the app')
	await vi.waitFor(() => expect(copies).toEqual([{text: 'copied in the app', copied: true}]))
	stop()
	vi.unstubAllGlobals()
})

test('a second paste right after the first keeps both', () => {
	vi.useFakeTimers()
	const {keys, pasted, press, paste, stop} = viewer()
	press({key: 'v', code: 'KeyV', ctrlKey: true})
	press({key: 'v', code: 'KeyV', ctrlKey: true})
	// The first one goes without text, the second gets the clipboard
	expect(keys).toEqual([['v'.charCodeAt(0), 'KeyV', undefined]])
	paste('second')
	expect(pasted).toEqual(['second'])
	expect(keys).toHaveLength(2)
	// No timer is left to send a third
	vi.advanceTimersByTime(200)
	expect(keys).toHaveLength(2)
	stop()
})
