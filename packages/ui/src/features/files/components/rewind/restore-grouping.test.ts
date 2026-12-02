import {describe, expect, test} from 'vitest'

import type {FileSystemItem} from '@/features/files/types'

import {groupRestoreByDestination} from './restore-grouping'

const item = (path: string) => ({path}) as FileSystemItem
const germanFolders = {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}

describe('groupRestoreByDestination', () => {
	const selected = [
		item('/Backups/snap/Home/Documents/Notes/todo.txt'),
		item('/Backups/snap/Home/Documents/Notes/ideas.md'),
		item('/Backups/snap/Home/Photos'),
		item('/Backups/snap/Apps/Memos/data.db'),
		item('/External/elsewhere.txt'),
	]

	test('groups items by the folder they go back to', () => {
		expect(groupRestoreByDestination(selected, 'snap')).toStrictEqual(
			new Map([
				['/Home/Documents/Notes', selected.slice(0, 2).map(({path}) => path)],
				['/Home', ['/Backups/snap/Home/Photos']],
				['/Apps/Memos', ['/Backups/snap/Apps/Memos/data.db']],
			]),
		)
	})

	test('restores a snapshot from before the rename into the renamed home folders', () => {
		const groups = groupRestoreByDestination(selected, 'snap', germanFolders)
		expect([...groups.keys()]).toStrictEqual(['/Home/Dokumente/Notes', '/Home', '/Apps/Memos'])
	})
})
