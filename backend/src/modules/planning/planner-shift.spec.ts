import {describe, expect, it} from 'vitest';
import {fleetDay, laneShift, verifySolvedShift, type ShiftRow} from './planner-shift';

const day = (shifts: ShiftRow[] = []) => fleetDay('2030-01-02', 'America/Chicago', shifts);
const scheduled = (extra: Partial<ShiftRow> = {}): ShiftRow => ({
  id: 'morning', driverId: 'd1', vehicleId: 'v1', status: 'scheduled',
  scheduledStart: new Date('2030-01-02T14:30Z'), scheduledEnd: new Date('2030-01-02T22:00Z'), ...extra,
});

describe('fleet operating day and shift contract', () => {
  it.each([
    ['2030-01-02','America/Chicago','2030-01-02T14:00:00.000Z'],
    ['2026-03-07','America/Chicago','2026-03-07T14:00:00.000Z'],
    ['2026-03-08','America/Chicago','2026-03-08T13:00:00.000Z'],
    ['2026-11-01','America/Chicago','2026-11-01T14:00:00.000Z'],
    ['2026-03-08','Asia/Kathmandu','2026-03-08T02:15:00.000Z'],
    ['2026-03-08','Pacific/Auckland','2026-03-07T19:00:00.000Z'],
    ['2026-03-08','UTC','2026-03-08T08:00:00.000Z'],
  ])('anchors %s at 08:00 in %s', (date,zone,expected) => {
    expect(laneShift(fleetDay(date,zone,[]), 'v1', 'd1', 480)?.start).toBe(expected);
  });
  it('never substitutes the host zone for an invalid timezone, invalid date, or skipped local day', () => {
    for(const [date, zone] of [['2030-02-30','UTC'],['2030-01-02','No/SuchZone'],['2011-12-30','Pacific/Apia']])
      expect(() => fleetDay(date, zone, [])).toThrow();
  });
  it('uses the actual bound shift, caps elapsed time, and permits overnight returns', () => {
    const s = scheduled({scheduledStart:new Date('2026-10-31T23:00-05:00'), scheduledEnd:new Date('2026-11-01T05:00-06:00')});
    const overnight = fleetDay('2026-10-31', 'America/Chicago',[s]);
    expect(laneShift(overnight,'v1','d1',480)).toMatchObject({start:'2026-11-01T04:00:00.000Z',end:'2026-11-01T11:00:00.000Z'});
    expect(laneShift(overnight,'v1','d1',240)?.end).toBe('2026-11-01T08:00:00.000Z');
  });
  it('does not invent availability for missing, cancelled, reassigned or split shifts', () => {
    for(const rows of [[scheduled({status:'cancelled'})], [scheduled({status:'no_show'})], [scheduled({vehicleId:'v2'})],
      [scheduled({driverId:'d2'})], [scheduled({scheduledStart:new Date('2030-01-02T00:30Z')})], [scheduled(),scheduled({id:'night'})],
      [scheduled(),scheduled({id:'other',driverId:'d2'})]]) expect(laneShift(day(rows),'v1','d1',480)).toBeNull();
    expect(laneShift(day([scheduled()]),'v1',null,480)).toBeNull();
    expect(laneShift(day([scheduled({vehicleId:undefined})]),'v1','d1',480)?.shiftId).toBe('morning');
  });
  it('rejects ignored later departures, arrivals outside the shift, and return legs past shift end', () => {
    const lane = laneShift(day([scheduled()]),'v1','d1',480)!;
    const epoch = Date.parse('2030-01-02T14:00Z');
    const route = {vehicle_id:'v1',start_offset_seconds:1800,total_duration_s:3600,total_distance_m:1000,
      ordered_stops:[{stop_id:'s1',sequence:1,eta:'2030-01-02T15:00Z'}]};
    expect(() => verifySolvedShift(route,lane,epoch)).not.toThrow();
    for (const result of [{...route,start_offset_seconds:undefined}, {...route,total_duration_s:28_000},
      {...route,ordered_stops:[{...route.ordered_stops[0],eta:'2030-01-02T14:15Z'}]}])
      expect(() => verifySolvedShift(result,lane,epoch)).toThrow();
  });
  it.each([
    ['driver only','d1','other-truck','2030-01-02T16:00:00.000Z'],
    ['truck only','other-driver','v1','2030-01-02T16:00:00.000Z'],
    ['both','d1','v1','2030-01-02T16:00:00.000Z'],
    ['neither','other-driver','other-truck','2030-01-02T14:00:00.000Z'],
  ])('respects prior overnight occupancy of %s without taking an unrelated lane offline', (_label,driverId,vehicleId,expected) => {
    const prior = scheduled({id:'night',driverId,vehicleId,scheduledStart:new Date('2030-01-02T05:00Z'), scheduledEnd:new Date('2030-01-02T16:00Z')});
    const available = fleetDay('2030-01-02','America/Chicago',[],[prior]);
    expect(laneShift(available,'v1','d1',480)).toMatchObject({start:expected,end:'2030-01-02T22:00:00.000Z'});
  });
  it.each([
    ['exact handoff','2030-01-02T14:30:00Z',true],
    ['one millisecond overlap','2030-01-02T14:30:00.001Z',false],
  ])('%s compares actual instants before rounding', (_label,end,allowed) => {
    for(const ids of [{driverId:'d1',vehicleId:'v2'},{driverId:'d2',vehicleId:'v1'}]){
      const prior=scheduled({id:'night',...ids,scheduledStart:new Date('2030-01-02T04:00Z'),scheduledEnd:new Date(String(end))});
      const result=laneShift(fleetDay('2030-01-02','America/Chicago',[scheduled()],[prior]),'v1','d1',480);
      expect(!!result).toBe(allowed);
    }
  });
  it.each([
    ['2026-03-08','2026-03-07T23:00:00-06:00','2026-03-08T10:00:00-05:00','2026-03-08T15:00:00.000Z','2026-03-08T21:00:00.000Z'],
    ['2026-11-01','2026-10-31T23:00:00-05:00','2026-11-01T10:00:00-06:00','2026-11-01T16:00:00.000Z','2026-11-01T22:00:00.000Z'],
  ])('uses actual elapsed occupation and local 16:00 fallback deadline across %s', (date,start,end,expected,latest) => {
    const previous=scheduled({id:'night',scheduledStart:new Date(start),scheduledEnd:new Date(end)});
    expect(laneShift(fleetDay(date,'America/Chicago',[],[previous]),'v1','d1',480)).toMatchObject({start:expected,end:latest});
  });
  it('reserves the later repeated hour by offset and does not merge same-looking local times', () => {
    const early=scheduled({id:'first',scheduledStart:new Date('2026-11-01T01:00-05:00'), scheduledEnd:new Date('2026-11-01T01:30-05:00')});
    const late=scheduled({id:'later',driverId:'d2',scheduledStart:new Date('2026-11-01T01:00-06:00'), scheduledEnd:new Date('2026-11-01T01:30-06:00')});
    const zoneDay=fleetDay('2026-11-01','America/Chicago',[early,late]);
    expect(laneShift(zoneDay,'v1','d1',480)?.end).toBe('2026-11-01T06:30:00.000Z');
    expect(laneShift(zoneDay,'v1','d2',480)?.start).toBe('2026-11-01T07:00:00.000Z');
  });
  it('does not turn two back-to-back roster entries into one extra-long shift', () => {
    const first=scheduled({scheduledEnd:new Date('2030-01-02T18:00Z')});
    const second=scheduled({id:'afternoon',scheduledStart:first.scheduledEnd});
    expect(laneShift(day([second,first]),'v1','d1',720)).toMatchObject({shiftId:first.id,end:'2030-01-02T18:00:00.000Z'});
    expect(laneShift(day([first,{...second,scheduledStart:new Date('2030-01-02T18:30Z')}]),'v1','d1',720)).toBeNull();
  });
  it('keeps fallback within its original end, blocks a fully occupied lane, and ignores cancelled neighbours', () => {
    const all=scheduled({id:'long',scheduledStart:new Date('2030-01-01T05:00Z'),scheduledEnd:new Date('2030-01-02T22:00Z')});
    const next=scheduled({id:'next',driverId:'d2',scheduledStart:new Date('2030-01-02T17:00Z'),scheduledEnd:new Date('2030-01-02T18:00Z')});
    expect(laneShift(fleetDay('2030-01-02','America/Chicago',[],[all]),'v1','d1',480)).toBeNull();
    expect(laneShift(fleetDay('2030-01-02','America/Chicago',[],[next,{...all,status:'cancelled'}]),'v1','d1',480)?.end).toBe('2030-01-02T17:00:00.000Z');
  });
});
