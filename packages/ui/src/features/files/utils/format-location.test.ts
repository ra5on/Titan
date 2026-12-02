import type {TFunction} from 'i18next'
import {describe, expect, test, vi} from 'vitest'

import {formatLocation} from './format-location'
import {localizedFolderName} from './localized-folder-name'

// Files' constants pull in every viewer; the audio one reaches the tRPC client
vi.mock('@/features/files/components/file-viewer/audio-viewer', () => ({AudioViewer: () => null}))

const labels = {home: 'Home', apps: 'Apps', machines: 'Machines', network: 'Network', trash: 'Trash'}
const t = ((key: string) => (key === 'files-home-folder.documents' ? 'Dokumente' : key)) as unknown as TFunction

describe('formatLocation', () => {
	test('names the folders down to the item, from the root the sidebar names', () => {
		expect(formatLocation('/Home/Documents/Taxes/receipt.pdf', {homePath: '/Home', labels})).toBe(
			'Home › Documents › Taxes',
		)
		expect(formatLocation('/Home/receipt.pdf', {homePath: '/Home', labels})).toBe('Home')
	})

	test('translates a home folder segment', () => {
		const folderName = (path: string) => localizedFolderName(path, {homePath: '/Home', t})
		expect(formatLocation('/Home/Documents/Taxes/receipt.pdf', {homePath: '/Home', labels, folderName})).toBe(
			'Home › Dokumente › Taxes',
		)
		// Deeper down a "Documents" is the user's own and keeps its name
		expect(formatLocation('/Home/Taxes/Documents/receipt.pdf', {homePath: '/Home', labels, folderName})).toBe(
			'Home › Taxes › Documents',
		)
	})

	test('translates in a member’s home, not under the owner’s', () => {
		const folderName = (path: string) => localizedFolderName(path, {homePath: '/Users/anna', t})
		expect(formatLocation('/Users/anna/Documents/a.txt', {homePath: '/Users/anna', labels, folderName})).toBe(
			'Home › Dokumente',
		)
		expect(formatLocation('/Home/Documents/a.txt', {homePath: '/Users/anna', labels, folderName})).toBe(
			'Home › Documents',
		)
	})

	test('leaves other roots as they are', () => {
		const folderName = (path: string) => localizedFolderName(path, {homePath: '/Home', t})
		expect(formatLocation('/Apps/nextcloud/Documents/a.txt', {homePath: '/Home', labels, folderName})).toBe(
			'Apps › nextcloud › Documents',
		)
		expect(formatLocation('/External/usb/Documents/a.txt', {homePath: '/Home', labels, folderName})).toBe(
			'usb › Documents',
		)
	})
})
