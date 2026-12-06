/* The on-count in a room row: "3 of 5 on", "All on", "All off", "Offline" (no light in the room is available).
   Counts are over the room's available lights. Pure, unit-tested in web/test/room-status.test.ts. */
export function roomStatus(on: number, online: number): string {
  if (!online) return 'Offline';
  if (!on) return 'All off';
  return on >= online ? 'All on' : `${on} of ${online} on`;
}
