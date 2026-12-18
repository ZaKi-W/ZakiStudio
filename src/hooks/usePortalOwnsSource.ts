/**
 * Legacy helper retained for the recording HUD.
 * Only Windows and macOS are supported, where the app always owns source selection.
 */
export function usePortalOwnsSource(): boolean {
	return false;
}
