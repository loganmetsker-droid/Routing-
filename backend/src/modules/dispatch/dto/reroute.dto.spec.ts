import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EXCEPTION_CATEGORIES, RequestRerouteDto, REROUTE_ACTIONS } from './reroute.dto';

describe('RequestRerouteDto', () => {
  const request = { action: 'remove_stop', exceptionCategory: 'customer_not_ready' };

  it.each(['   ', '\t\n\u00a0', 'xx'])('rejects a blank or too-short rationale (%#)', async (reason) => {
    const errors = await validate(plainToInstance(RequestRerouteDto, { ...request, reason }));
    expect(errors.map(error => error.property)).toEqual(['reason']);
  });

  it('accepts a removal with a recorded reason', async () => {
    const dto = plainToInstance(RequestRerouteDto, { ...request, reason: 'Receiver unavailable' });
    expect(await validate(dto)).toEqual([]);
  });
});

describe('reroute dto constants', () => {
  it('contains expected exception categories', () => {
    expect(EXCEPTION_CATEGORIES).toEqual(
      expect.arrayContaining([
        'urgent_insert',
        'vehicle_unavailable',
        'driver_unavailable',
        'missed_time_window',
        'traffic_delay',
        'customer_not_ready',
        'no_show',
        'capacity_issue',
      ]),
    );
  });

  it('contains expected reroute actions', () => {
    expect(REROUTE_ACTIONS).toEqual(
      expect.arrayContaining([
        'reorder_stops',
        'reassign_stop_to_route',
        'split_route',
        'hold_stop',
        'remove_stop',
        'reassign_driver',
      ]),
    );
  });
});
