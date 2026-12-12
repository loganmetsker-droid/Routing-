import { describe, expect, it } from 'vitest';
import { readImportCoordinate } from './jobsImportCoordinates';

describe('supplied coordinates during Jobs import', () => {
  it('preserves unambiguous supplied values, including zero and the valid bounds', () => {
    expect(readImportCoordinate({ deliveryLat: ' 0 ', deliveryLng: '-180' }, 'delivery', 1)).toEqual({ lat: 0, lng: -180 });
    expect(readImportCoordinate({ pickupLocation: { lat: 90, lng: 0 } }, 'pickup', 1)).toEqual({ lat: 90, lng: 0 });
    expect(readImportCoordinate({ deliveryLocation: { type: 'Point', coordinates: [-94.5854, 39.0839] } }, 'delivery', 1))
      .toEqual({ lat: 39.0839, lng: -94.5854 });
  });

  it('keeps address-only rows in the existing geocoding path', () => {
    expect(readImportCoordinate({ deliveryLat: '', deliveryLng: '  ' }, 'delivery', 1)).toBeUndefined();
    expect(readImportCoordinate({ deliveryLocation: null }, 'delivery', 1)).toBeUndefined();
    expect(readImportCoordinate({ deliveryAddress: 'Fixture address' }, 'delivery', 1)).toBeUndefined();
  });

  it.each([
    { pickupLat: '0', pickupLng: '  ' },
    { pickupLat: '0x20', pickupLng: '30' },
    { pickupLat: '-90.01', pickupLng: '30' },
    { pickupLat: '.5', pickupLng: '180.0001' },
    { pickupLocation: { lat: true, lng: 0 } },
    { pickupLocation: { lat: 10, lng: Number.POSITIVE_INFINITY } },
    { pickupLocation: { type: 'Point', coordinates: [90] } },
    { pickupLocation: { lat: 11, longitude: 22 } },
    { pickupLocation: { lat: 11, lng: 22, latitude: 33, longitude: 44 } },
    { pickupLocation: { type: 'Point', coordinates: [60, 40], lat: 41, lng: 61 } },
    { pickupLocation: { lat: 11, lng: 22 }, pickupLat: '33', pickupLng: '44' },
  ])('identifies the blocked row without echoing any supplied values', (record) => {
    expect(() => readImportCoordinate(record, 'pickup', 2)).toThrow(
      'Import blocked: Job 2 has invalid pickup coordinates.',
    );
  });
});
