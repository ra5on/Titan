// Whether the owner opens an app in a window inside Titan instead of a browser tab. Off unless turned on.
export function opensInViewer({
	appId,
	isMember,
	torOnly,
	openInViewer,
}: {
	appId: string
	isMember: boolean
	torOnly?: boolean
	openInViewer?: readonly string[]
}) {
	return !isMember && !torOnly && (openInViewer ?? []).includes(appId)
}
