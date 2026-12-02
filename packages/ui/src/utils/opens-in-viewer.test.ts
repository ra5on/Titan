import {expect, test} from 'vitest'

import {opensInViewer} from '@/utils/opens-in-viewer'

test('apps open in a browser tab unless the owner chose a window inside Titan for them', () => {
	expect(opensInViewer({appId: 'tailscale', isMember: false, openInViewer: []})).toBe(false)
	expect(opensInViewer({appId: 'tailscale', isMember: false})).toBe(false)
	expect(opensInViewer({appId: 'tailscale', isMember: false, openInViewer: ['nextcloud']})).toBe(false)
	expect(opensInViewer({appId: 'tailscale', isMember: false, openInViewer: ['tailscale']})).toBe(true)
	// Members and Tor-only apps always get a tab
	expect(opensInViewer({appId: 'tailscale', isMember: true, openInViewer: ['tailscale']})).toBe(false)
	expect(opensInViewer({appId: 'tailscale', isMember: false, torOnly: true, openInViewer: ['tailscale']})).toBe(false)
})
