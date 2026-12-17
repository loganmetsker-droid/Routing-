import { describe, expect, it } from 'vitest';
import { buildPodRows, formatDateParts, resolvePodTimezone, rowStatus, serializePodCsvCell } from './podPresentation';
import type { RouteRunStopRecord } from '../features/dispatch/api/routeRunsApi';

const stop = (overrides: Partial<RouteRunStopRecord> = {}): RouteRunStopRecord => ({
  id: 'stop-1',
  routeId: 'route-1',
  jobId: 'job-1',
  jobStopId: 'job-stop-1',
  stopSequence: 1,
  status: 'PENDING',
  ...overrides,
});

describe('proof-of-delivery truth and timezone presentation', () => {
  it.each(['=1+1', '+SUM(1,1)', '-1+2', '@SUM(1,1)', '  =1+1', '\t=1+1'])
    ('exports a formula-leading customer value as literal CSV text: %s', (value) => {
      expect(serializePodCsvCell(value)).toBe(`"'${value.replace(/"/g, '""')}"`);
    });

  it('preserves structural CSV escaping for ordinary text', () => {
    expect(serializePodCsvCell('A "quoted", customer')).toBe('"A ""quoted"", customer"');
  });

  it('keeps an absent proof requirement unknown instead of calling it not required', () => {
    expect(rowStatus(stop())).toMatchObject({
      label: 'Unknown',
      validation: 'Proof requirement is unknown',
    });
    expect(rowStatus(stop({ proofRequired: false }))).toMatchObject({ label: 'Not required' });
  });

  it.each(['PENDING', 'ARRIVED'])('shows %s proof as pending, not missing', status => {
    expect(rowStatus(stop({ status, proofRequired: true })).label).toBe('Evidence pending');
  });

  it('retains a missing-proof warning after service or departure', () => {
    expect(rowStatus(stop({ status: 'SERVICED', proofRequired: true })).label).toBe('Evidence missing');
    expect(rowStatus(stop({ status: 'ARRIVED', actualDeparture: '2026-12-15T12:00:00Z', proofRequired: true })).label).toBe('Evidence missing');
  });

  it('does not invent a customer, recipient, or Denver location', () => {
    const [row] = buildPodRows([], [stop()], [], [], 'UTC');
    expect(row).toMatchObject({
      customerName: 'Unknown customer',
      customerLocation: 'Unknown location',
      recipientName: 'Unknown',
      recipientTitle: 'Unknown',
      timestampLabel: 'Unknown',
      operationalDate: 'Unknown',
    });
  });

  it('formats a single instant in the configured organization timezone with an explicit zone', () => {
    const chicago = formatDateParts('2026-09-21T18:00:00.000Z', 'America/Chicago');
    const utc = formatDateParts('2026-09-21T18:00:00.000Z', 'UTC');
    expect(chicago.time).toMatch(/1:00 PM CDT/);
    expect(utc.time).toMatch(/6:00 PM UTC/);
    expect(resolvePodTimezone('not/a-zone')).toEqual({ timeZone: 'UTC', fallback: true });
  });

  it('labels stop timestamps as operational events rather than evidence capture', () => {
    const [row] = buildPodRows([], [stop({
      actualArrival: '2026-09-21T18:00:00.000Z',
      plannedArrival: '2026-09-21T17:30:00.000Z',
    })], [], [], 'UTC');
    expect(row.timestampLabel).toBe('Stop arrived');
    expect(row.operationalAt).toContain('UTC');
  });
});
