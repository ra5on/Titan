import {trpcReact} from '@/trpc/trpc'

// The owner's choice for one app. Members don't have it, so it isn't asked for them.
export function useOpenInViewer(appId: string, {enabled = true}: {enabled?: boolean} = {}) {
	const utils = trpcReact.useUtils()
	const listQ = trpcReact.apps.openInViewer.useQuery(undefined, {enabled})
	const setMut = trpcReact.apps.setOpenInViewer.useMutation({
		onSettled: () => utils.apps.openInViewer.invalidate(),
	})
	return {
		openInViewer: listQ.data?.includes(appId) ?? false,
		setOpenInViewer: (value: boolean) => setMut.mutate({appId, enabled: value}),
		isPending: setMut.isPending,
	}
}
