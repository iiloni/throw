import { expect, it } from 'vitest';
import { mountOf } from './lastingDir';

const MOUNTS = `700 600 0:52 / / rw,relatime - overlay overlay rw,lowerdir=/x
701 700 0:55 / /proc rw,nosuid - proc proc rw
702 700 0:56 / /dev rw - tmpfs tmpfs rw
703 700 8:1 /volumes/backups/_data /data/backups rw,relatime master:1 - ext4 /dev/sda1 rw
704 700 8:1 /volumes/attachments/_data /data/attachments rw,relatime - ext4 /dev/sda1 rw
705 700 0:57 / /data/scratch rw - tmpfs tmpfs rw
`;

it('finds the mount a directory is on', () => {
  expect(mountOf('/data/attachments', MOUNTS)).toEqual({
    point: '/data/attachments',
    type: 'ext4',
  });
  expect(mountOf('/data/attachments/deeper', MOUNTS)?.point).toBe('/data/attachments');
  expect(mountOf('/data/scratch', MOUNTS)?.type).toBe('tmpfs');
});

it('does not take a neighbour with a longer name, or no mount, for a volume', () => {
  expect(mountOf('/data/attachments-old', MOUNTS)).toEqual({ point: '/', type: 'overlay' });
  expect(mountOf('/data', MOUNTS)?.point).toBe('/');
});

it('takes the mount laid over another at the same place', () => {
  const over = `${MOUNTS}706 704 0:58 / /data/attachments rw - tmpfs tmpfs rw\n`;
  expect(mountOf('/data/attachments', over)?.type).toBe('tmpfs');
});
