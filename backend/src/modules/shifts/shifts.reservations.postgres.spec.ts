import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DataSource} from 'typeorm';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('Concurrent roster reservations on a disposable PostgreSQL database', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string, name: string) => require(join(process.cwd(), 'dist/backend/src/modules', path))[name];
  const schema = 'trovan6_overnight_roster', app = 'shift-book-' + randomUUID().slice(0,12);
  let db: DataSource; let Driver: any, Vehicle: any, Shift: any, Route: any, Organization: any;
  let service: any;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['127.0.0.1','localhost'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname))
      throw new Error('Requires isolated loopback trovan6_audit database');
    Driver = compiled('drivers/entities/driver.entity.js','Driver');
    Vehicle = compiled('vehicles/entities/vehicle.entity.js','Vehicle');
    Shift = compiled('drivers/entities/shift.entity.js','Shift');
    Route = compiled('dispatch/entities/route.entity.js','Route');
    Organization = compiled('organizations/entities/organization.entity.js','Organization');
    const ShiftsService = compiled('shifts/shifts.service.js','ShiftsService');
    db = await new DataSource({type:'postgres',url,schema,applicationName:app,entities:[Organization,Driver,Vehicle,Shift,Route]}).initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_overnight_roster');
    await db.synchronize();
    service = new ShiftsService(db.getRepository(Shift));
  });
  afterAll(async () => {if (db?.isInitialized) await db.destroy();});
  async function fixture() {
    const org = await db.getRepository(Organization).save({name:'Synthetic',slug:randomUUID(),serviceTimezone:'America/Chicago'});
    const actor = {organizationId:org.id};
    const d = async () => (await db.getRepository(Driver).save({...actor,firstName:'Synthetic',lastName:'Roster',phone:'5550100999',
      email:randomUUID()+'@example.test',licenseNumber:randomUUID(),licenseExpiryDate:new Date('2031-01-01')})).id;
    const v = async () => (await db.getRepository(Vehicle).save({...actor,make:'Synthetic',model:'Truck',year:2026,
      licensePlate:randomUUID().slice(0,18),currentLocation:{lat:1,lng:2}})).id;
    return {actor, d1:await d(),d2:await d(),v1:await v(),v2:await v()};
  }
  const book = (actor: any, driverId: string, vehicleId: string | undefined, start: string, end: string) =>
    service.create({driverId,vehicleId,shiftDate:start.slice(0,10),scheduledStart:start,scheduledEnd:end},actor);
  const overnight = ['2030-01-02T23:00:00-06:00','2030-01-03T10:00:00-06:00'] as const;
  const morning = ['2030-01-03T08:00:00-06:00','2030-01-03T16:00:00-06:00'] as const;
  it('rejects ambiguous local times instead of guessing a DST offset, without storing a shift',async()=>{
    const f=await fixture();
    await expect(book(f.actor,f.d1,f.v1,'2026-11-01T01:15:00','2026-11-01T02:00:00-06:00')).rejects.toMatchObject({status:400});
    await expect(book(f.actor,f.d1,f.v1,'2026-11-01T01:15:00-05:00','2026-11-01T01:45:00')).rejects.toMatchObject({status:400});
    expect(await service.findAll(f.actor)).toHaveLength(0);
  });
  it.each(['driver only','truck only','both'])('two waiting writers cannot reserve the same %s', async common => {
    const f = await fixture(), lock = db.createQueryRunner();
    await lock.connect(); await lock.startTransaction();
    let outcome: Promise<PromiseSettledResult<any>[]>;
    try {
      await lock.manager.getRepository(Organization).findOne({where:{id:f.actor.organizationId},lock:{mode:'pessimistic_write'}});
      outcome = Promise.allSettled([book(f.actor,f.d1,f.v1,...overnight),
        book(f.actor,common === 'truck only'?f.d2:f.d1,common === 'driver only'?f.v2:f.v1,...morning)]);
      const deadline = Date.now()+4000;
      let waiting = 0;
      while(waiting<2 && Date.now()<deadline) {
        // Use an independent statement/session, not the lock holder's cached statistics snapshot.
        const [s] = await db.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'",[app]);
        waiting = s.waiting; if(waiting<2) await delay(15);
      }
      expect(waiting).toBeGreaterThanOrEqual(2);
    } finally { await lock.commitTransaction(); await lock.release(); }
    const result = await outcome;
    expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const refused = result.find(r=>r.status==='rejected') as PromiseRejectedResult;
    expect(refused.reason.getStatus()).toBe(409);
    expect(await service.findAll(f.actor)).toHaveLength(1);
  },12000);
  it.each([
    ['spring forward','2026-03-07T23:00:00-06:00','2026-03-08T03:00:00-05:00','2026-03-08T01:59:59-06:00','2026-03-08T07:00:00-05:00'],
    ['fall back','2026-10-31T23:00:00-05:00','2026-11-01T01:30:00-06:00','2026-11-01T01:30:00-05:00','2026-11-01T04:00:00-06:00'],
  ])('%s: detects overlap but allows the exact next instant', async (_name,start,end,collision,later)=>{
    const f=await fixture();
    const first=await book(f.actor,f.d1,f.v1,start,end);
    await expect(book(f.actor,f.d2,f.v1,collision,later)).rejects.toMatchObject({status:409});
    const second=await book(f.actor,f.d1,f.v1,end,later);
    expect(second.scheduledStart.getTime()).toBe(first.scheduledEnd.getTime());
    expect(await service.findAll(f.actor)).toHaveLength(2);
  });
  it('permits disjoint resources, releases cancelled reservations, and rejects foreign references',async()=>{
    const f=await fixture(), other=await fixture();
    const original=await book(f.actor,f.d1,f.v1,...overnight);
    await book(f.actor,f.d2,f.v2,...morning);
    await expect(book(other.actor,other.d1,f.v1,...morning)).rejects.toMatchObject({status:404});
    await service.cancelShift(original.id,undefined,f.actor);
    const replacement=await book(f.actor,f.d1,f.v1,...morning);
    expect(replacement.status).toBe('scheduled');
  });
  it('starting an adjacent shift waits for the prior running shift to actually end',async()=>{
    const f=await fixture(), first=await book(f.actor,f.d1,f.v1,...overnight);
    const second=await book(f.actor,f.d2,f.v1,overnight[1],morning[1]);
    await service.startShift(first.id,f.actor);
    await expect(service.startShift(second.id,f.actor)).rejects.toMatchObject({status:409});
    expect((await service.findOne(second.id,f.actor)).status).toBe('scheduled');
    await service.endShift(first.id,f.actor);
    expect((await service.startShift(second.id,f.actor)).status).toBe('in_progress');
  });
  it('published run prevents conflicting roster changes, but permits its own fully covered crew',async()=>{
    const f=await fixture();
    await db.getRepository(Route).save({...f.actor,driverId:f.d1,vehicleId:f.v1,status:'assigned',jobIds:[],
      plannedStart:new Date(morning[0]),totalDurationMinutes:60,routeData:{solvedDurationSeconds:3600}});
    await expect(book(f.actor,f.d2,f.v1,...overnight)).rejects.toMatchObject({status:409});
    await expect(book(f.actor,f.d1,f.v2,...overnight)).rejects.toMatchObject({status:409});
    await expect(book(f.actor,f.d1,f.v1,overnight[0],'2030-01-03T08:30:00-06:00')).rejects.toMatchObject({status:409});
    expect(await service.findAll(f.actor)).toHaveLength(0);
    expect((await book(f.actor,f.d1,f.v1,...overnight)).status).toBe('scheduled');
  });
});
