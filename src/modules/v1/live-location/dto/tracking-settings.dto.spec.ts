import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { TrackingSettingsDto } from './tracking-settings.dto';
import {
  DEFAULT_TRACKING_SETTINGS,
  MAP_VEHICLE_ICONS,
} from '../tracking-settings.service';

const errorsFor = (payload: Record<string, unknown>) =>
  validateSync(plainToInstance(TrackingSettingsDto, payload)).map(
    (e) => e.property,
  );

describe('map vehicle icon setting', () => {
  it('defaults to the van', () => {
    expect(DEFAULT_TRACKING_SETTINGS.mapVehicleIcon).toBe('van');
  });

  it.each(MAP_VEHICLE_ICONS)('accepts %s', (icon) => {
    expect(errorsFor({ mapVehicleIcon: icon })).toEqual([]);
  });

  it.each(['plane', '', 'VAN', 3])('rejects %p', (icon) => {
    expect(errorsFor({ mapVehicleIcon: icon })).toContain('mapVehicleIcon');
  });

  it('is optional', () => {
    expect(errorsFor({})).toEqual([]);
  });
});
