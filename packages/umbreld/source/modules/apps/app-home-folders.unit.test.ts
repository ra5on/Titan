import {describe, expect, test} from 'vitest'

import {migrateLegacyStorageSource} from './app.ts'
import {legacyHomeFolderNames} from '../files/home-folder-names.ts'

const german = {downloads: 'Downloads', documents: 'Dokumente', photos: 'Fotos', videos: 'Videos'}

describe('migrateLegacyStorageSource()', () => {
	test("binds apps' home/Documents and home/Photos to the owner's folders for those roles", () => {
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/home/Documents', german)).toBe('${UMBREL_ROOT}/home/Dokumente')
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/home/Photos/Library', german)).toBe(
			'${UMBREL_ROOT}/home/Fotos/Library',
		)
		expect(migrateLegacyStorageSource('$UMBREL_ROOT/home/Photos', german)).toBe('$UMBREL_ROOT/home/Fotos')
		expect(migrateLegacyStorageSource('/home/umbrel/umbrel/home/Documents/x', german, '/home/umbrel/umbrel/')).toBe(
			'/home/umbrel/umbrel/home/Dokumente/x',
		)
	})

	test('still moves pre-1.0 storage paths', () => {
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/data/storage/downloads', german)).toBe(
			'${UMBREL_ROOT}/home/Downloads',
		)
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/data/storage', german)).toBe('${UMBREL_ROOT}/home')
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/data/storage/Photos', german)).toBe('${UMBREL_ROOT}/home/Fotos')
	})

	test('leaves other sources and English owners alone', () => {
		for (const source of [
			'${UMBREL_ROOT}/home',
			'${UMBREL_ROOT}/home/Documents2',
			'${UMBREL_ROOT}/home/Music/Documents',
			'${APP_DATA_DIR}/data/Photos',
			'/home/Documents',
			'./data',
		]) {
			expect(migrateLegacyStorageSource(source, german, '/home/umbrel/umbrel')).toBe(source)
		}
		expect(migrateLegacyStorageSource('${UMBREL_ROOT}/home/Photos', legacyHomeFolderNames)).toBe(
			'${UMBREL_ROOT}/home/Photos',
		)
	})

	test('is idempotent', () => {
		const once = migrateLegacyStorageSource('${UMBREL_ROOT}/home/Documents/x', german)
		expect(migrateLegacyStorageSource(once, german)).toBe(once)
	})
})
