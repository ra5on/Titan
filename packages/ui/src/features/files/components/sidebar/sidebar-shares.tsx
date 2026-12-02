import {AnimatePresence, motion} from 'motion/react'
import {useTranslation} from 'react-i18next'
import {useNavigate} from 'react-router-dom'

import {ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger} from '@/components/ui/context-menu'
import {SidebarItem} from '@/features/files/components/sidebar/sidebar-item'
import {useLocalizedFolderName} from '@/features/files/hooks/use-localized-folder-name'
import {useNavigate as useFilesNavigate} from '@/features/files/hooks/use-navigate'
import {useIsFilesReadOnly} from '@/features/files/providers/files-capabilities-context'
import {Share} from '@/features/files/types'
import {useQueryParams} from '@/hooks/use-query-params'

export function SidebarShares({
	shares,
	pools = [],
}: {
	shares: (Share | null)[]
	pools?: {name: string; path: string}[]
}) {
	const {t} = useTranslation()
	const {navigateToDirectory, currentPath} = useFilesNavigate()
	const navigate = useNavigate()
	const {addLinkSearchParams} = useQueryParams()
	const isReadOnly = useIsFilesReadOnly()
	const folderName = useLocalizedFolderName()

	const openShareInfoDialog = (share: Share) => {
		navigate({
			search: addLinkSearchParams({
				dialog: 'files-share-info',
				'files-share-info-name': share ? folderName(share.path, share.name) : '',
				'files-share-info-path': share?.path || '',
			}),
		})
	}

	return (
		<AnimatePresence initial={false}>
			{shares.map((share: Share | null) => {
				if (!share) return null
				const pool = pools.find(({path}) => share.path === path || share.path.startsWith(`${path}/`))
				// The share's own name, except a home folder's, which reads in the UI's language
				const name = folderName(share.path, share.name)
				return (
					<motion.div
						key={`sidebar-share-${share.path}`}
						initial={{opacity: 0, height: 0}}
						animate={{opacity: 1, height: 'auto'}}
						exit={{opacity: 0, height: 0}}
						transition={{duration: 0.2}}
					>
						<ContextMenu>
							<ContextMenuTrigger asChild>
								<div title={pool && `${name} · ${pool.name}`}>
									<SidebarItem
										item={{
											name: pool ? `${name} · ${pool.name}` : name,
											path: share.path,
											type: 'directory',
										}}
										isActive={currentPath === share.path}
										onClick={() => navigateToDirectory(share.path)}
										disabled={share.available === false}
									/>
								</div>
							</ContextMenuTrigger>
							{/* We don't allow context menu in read-only mode */}
							{!isReadOnly ? (
								<ContextMenuContent>
									<ContextMenuItem onClick={() => openShareInfoDialog(share)}>
										{t('files-action.sharing')}
									</ContextMenuItem>
								</ContextMenuContent>
							) : null}
						</ContextMenu>
					</motion.div>
				)
			})}
		</AnimatePresence>
	)
}
