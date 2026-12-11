import { describe, expect, it } from 'vitest';
import { Route } from '../dispatch/entities/route.entity';
import { bookingsConflict, routeReservation } from './route-reservation';

const route = (start: string, seconds: number, extra: Partial<Route> = {}) => routeReservation(Object.assign(new Route(), {
  vehicleId:'one', driverId:'alice', plannedStart:new Date(start), totalDurationMinutes: Math.round(seconds/60),
  routeData:{solvedDurationSeconds:seconds}, ...extra,
}));
describe('resource reservations at publish', () => {
  it.each([
    ['2026-03-08T01:30:00-06:00','2026-03-08T03:30:00-05:00'],
    ['2026-11-01T01:30:00-05:00','2026-11-01T01:30:00-06:00'],
    ['2029-12-31T23:30:00Z','2030-01-01T00:30:00Z'],
  ])('compares elapsed time across %s, not a wall-clock duration or shift date', (start, handoff) => {
    const next=route(handoff,1200);
    expect(bookingsConflict(route(start,3600),next)).toBe(false);
    expect(bookingsConflict(route(start,3601),next)).toBe(true);
    expect(bookingsConflict(route(start,3601,{driverId:'bob',vehicleId:'two'}),next)).toBe(false);
    expect(bookingsConflict(route(start,3601,{driverId:'bob'}),next)).toBe(true);
    expect(bookingsConflict(route(start,3601,{vehicleId:'two'}),next)).toBe(true);
  });
  it('never infers a release from a rounded older plan or a missing time', () => {
    const next=route('2030-01-02T08:00Z',3600);
    expect(bookingsConflict(route('2030-01-02T07:00Z',3600,{routeData:{routePlanId:'legacy'}}),next)).toBe(true);
    expect(bookingsConflict(route('2030-01-02T07:00Z',3600,{routeData:{},totalDurationMinutes:undefined}),next)).toBe(true);
    expect(bookingsConflict(route('2030-01-02T07:00Z',3600,{plannedStart:undefined}),next)).toBe(true);
  });
  it('does not shave a fraction of a second from a legacy v2 duration stored as decimal minutes',()=>{
    const short=route('2030-01-02T08:00:00Z',2,{routeData:{},totalDurationMinutes:0.03});
    expect(short.end).toBe(Date.parse('2030-01-02T08:00:02Z'));
    expect(bookingsConflict(short,route('2030-01-02T08:00:01.900Z',60))).toBe(true);
    expect(bookingsConflict(short,route('2030-01-02T08:00:02Z',60))).toBe(false);
  });
});
