import { describe, expect, it } from 'vitest';
import { cleanCargoLoad, hasConfirmedCargo, makeCargoConfirmation, measuredCargo, measuredManifest } from './cargo-confirmation';

const input = { palletCount: 2, palletLengthIn: 40, palletWidthIn: 42, palletHeightIn: 38, palletWeightLb: 600, stackable: false };
const load = measuredCargo({fragile:true, maxStackLevels:1},cleanCargoLoad(input));
const job = { id:'test-job',organizationId:'test-fleet',weight:load.totalWeightKg,volume:load.totalVolumeM3,quantity:4,routingRequirements:{load} };
describe('explicit and job-bound cargo evidence', () => {
  it('does not confuse a complete 600-lb load with evidence that an operator reviewed it', () => {
    expect(hasConfirmedCargo(job)).toBe(false);
    const receipt = makeCargoConfirmation(job,'dispatcher-a','measured');
    const confirmed = {...job,cargoConfirmation:receipt};
    expect(hasConfirmedCargo(confirmed)).toBe(true);
    expect(hasConfirmedCargo({...confirmed,id:'another-job'})).toBe(false);
    expect(hasConfirmedCargo({...confirmed,organizationId:'another-fleet'})).toBe(false);
    expect(hasConfirmedCargo({...confirmed,weight:String(job.weight)})).toBe(true);
    expect(hasConfirmedCargo({...confirmed,quantity:20})).toBe(false);
    expect(hasConfirmedCargo({...confirmed,routingRequirements:{load:{...load,fragile:false}}})).toBe(false);
  });
  it('requires explicit stackability, physical units and a whole pallet count', () => {
    for (const fields of [{stackable:undefined},{palletCount:1.5},{palletWeightLb:Infinity},{palletHeightIn:0},{weight:600}]) {
      expect(() => cleanCargoLoad({...input,...fields})).toThrow();
    }
    expect(() => measuredCargo(undefined,{...input,palletWeightLb:0.00001})).toThrow(/precision/);
  });
  it('preserves packing restrictions and does not overwrite a mixed manifest with uniform pallet data', () => {
    expect(load).toMatchObject({fragile:true,maxStackLevels:1,stackable:false,totalWeightKg:544.31});
    const group = {quantity:1,lengthIn:40,widthIn:42,heightIn:38,weightLb:600,stackable:false};
    expect(() => measuredCargo({palletGroups:[group,{...group,weightLb:400}]}, input)).toThrow(/different pallet groups/);
  });
  it('attests the actual groups without a representative or invented pallet size', () => {
    const group = {quantity:1,lengthIn:40,widthIn:42,heightIn:38,weightLb:600,stackable:false};
    const groups = [group,{...group,quantity:2,lengthIn:36,weightLb:300,fragile:true}];
    const manifest = measuredManifest({palletGroups:groups,palletWeightLb:99});
    expect(manifest.palletGroups).toEqual(groups); expect(manifest).not.toHaveProperty('palletWeightLb');
    expect(manifest).toMatchObject({palletCount:3,totalWeightKg:544.31});
    const updatedJob = {...job,routingRequirements:{load:manifest}};
    const receipt = makeCargoConfirmation(updatedJob,'dispatcher-a','manifest');
    expect(hasConfirmedCargo({...updatedJob,cargoConfirmation:receipt})).toBe(true);
    expect(() => measuredManifest({palletGroups:[{...group,stackable:null}]})).toThrow(/Every pallet group/);
    expect(() => measuredManifest({stackable:false,palletGroups:[{...group,stackable:true}]})).toThrow(/conflict/);
  });
});
