import { expect, test } from 'vitest';
import { driverAssignmentTime, driverRunTime, lastAssignmentCheck } from './driverAssignmentTime';

test('only a confirmed active start across fleet midnight establishes an overnight run', () => {
  const now = new Date('2026-11-01T07:30:00Z');
  const zone = 'America/Chicago';
  const active = { status: 'in_progress', actualStart: '2026-11-01T04:30:00Z' };
  expect(driverRunTime(active, zone, now)).toBe('Overnight · Started Oct 31, 11:30 PM CDT');
  expect(driverRunTime({ ...active, actualStart: '2026-11-01T06:30:00Z' }, zone, now))
    .toBe('Today · Started Nov 1, 1:30 AM CDT');
  expect(lastAssignmentCheck(now.getTime(), zone)).toBe('1:30 AM CST');
  expect(lastAssignmentCheck(now.getTime(), 'invalid')).toBe('7:30 AM UTC');
  for (const override of [{ status: 'completed' }, { status: 'dispatched' }, { actualStart: null },
    { actualStart: '2026-11-01T08:00:00Z' }, { actualStart: '2026-11-01T04:30:00' },
    { completedAt: '2026-11-01T05:00:00Z' }]) {
    expect(driverRunTime({ ...active, ...override }, zone, now)).toBeNull();
  }
  expect(driverRunTime(active, null, now)).toBeNull();
  expect(driverRunTime({ ...active, actualStart: '2026-03-08T05:55:00Z' }, zone, new Date('2026-03-08T08:01:00Z')))
    .toBe('Overnight · Started Mar 7, 11:55 PM CST');
  expect(driverRunTime({ ...active, actualStart: '2026-10-29T13:00:00Z' }, zone, now))
    .toBe('Started Oct 29, 8:00 AM CDT');
});

test('fleet midnight, rather than UTC midnight, determines today', () => {
  const now = new Date('2026-12-21T05:30:00Z');
  expect(driverAssignmentTime('2026-12-21T04:30:00Z', 'America/Chicago', now))
    .toBe('Today · Planned start: Dec 20, 10:30 PM CST');
  expect(driverAssignmentTime('2026-12-21T06:30:00Z', 'America/Chicago', now))
    .toBe('Upcoming · Planned start: Dec 21, 12:30 AM CST');
});

test('DST repeated hour retains the offset and unknown schedules stay unknown', () => {
  const now = new Date('2026-11-01T05:30:00Z');
  expect(driverAssignmentTime('2026-11-01T06:30:00Z', 'America/Chicago', now)).toMatch(/1:30 AM CDT/);
  expect(driverAssignmentTime('2026-11-01T07:30:00Z', 'America/Chicago', now)).toMatch(/1:30 AM CST/);
  expect(driverAssignmentTime('2026-11-01T07:30:00', 'America/Chicago', now)).toBeNull();
  expect(driverAssignmentTime('2026-11-01T07:30:00Z', 'unknown/fleet', now)).toBeNull();
  expect(driverAssignmentTime(null, 'America/Chicago', now)).toBeNull();
});
