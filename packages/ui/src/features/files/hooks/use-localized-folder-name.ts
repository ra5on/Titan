import {useCallback} from 'react'
import {useTranslation} from 'react-i18next'

import {useHomeFolders, useHomePath, useUntranslatedHomeFolders} from '@/features/files/hooks/use-home-path'
import {localizedFolderName} from '@/features/files/utils/localized-folder-name'

// What to call the folder at a path on screen (see localizedFolderName):
// `(path, fallback?) => name`, bound to the account's home and the UI language.
export function useLocalizedFolderName() {
	const {t} = useTranslation()
	const homePath = useHomePath()
	const homeFolders = useHomeFolders()
	const untranslated = useUntranslatedHomeFolders()
	return useCallback(
		(path: string, fallback?: string) => localizedFolderName(path, {homePath, homeFolders, untranslated, t, fallback}),
		[homePath, homeFolders, untranslated, t],
	)
}
