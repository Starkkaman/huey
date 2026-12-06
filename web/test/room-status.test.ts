import { describe, expect, it } from 'vitest';
import { roomStatus } from '../src/room-status';

describe('roomStatus: the on-count in a room row', () => {
  it('some on', () => expect(roomStatus(3, 5)).toBe('3 of 5 on'));
  it('all on', () => expect(roomStatus(4, 4)).toBe('All on'));
  it('all off', () => expect(roomStatus(0, 4)).toBe('All off'));
  it('every light unavailable', () => expect(roomStatus(0, 0)).toBe('Offline'));
});
