// The phone build doesn't serve phones; see link.web.ts (the desktop) and
// src/features/lain/desktopLink.ts (the phone's side).
export function startDesktopLink(_signedIn: boolean): () => void { return () => undefined; }
