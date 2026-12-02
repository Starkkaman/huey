// Light groups (lights with members): whole-group commands go to the group entity (one call, HA fans out);
// per-member commands (perMember, or strip stops) are delegated to each member's own driver.
import { haCaps, haLightDriver } from './ha-light.js';
import type { Driver, DriverCommand, DriverContext } from './types.js';

export const groupDriver: Driver = {
  id: 'group',
  minIntervalMs: 400,
  match: (light) => Array.isArray(light.members) && light.members.length > 0,
  caps: (light) => haCaps(light),
  async apply(cmd: DriverCommand, ctx: DriverContext) {
    const members = ctx.light(cmd.lightId)?.members ?? [];
    const { perMember } = cmd;
    if (!perMember && !cmd.stops) {
      await haLightDriver.apply(cmd, ctx);
      return;
    }
    const shared: Omit<DriverCommand, 'lightId' | 'perMember'> = { ...cmd };
    delete (shared as Partial<DriverCommand>).lightId;
    delete (shared as Partial<DriverCommand>).perMember;
    const targets = perMember ? Object.keys(perMember).filter((m) => members.includes(m)) : members;
    const results = await Promise.allSettled(
      targets.map(async (m) => {
        const driver = ctx.driverFor(m);
        if (!driver) throw new Error(`no driver for ${m}`);
        await driver.apply({ ...shared, ...(perMember?.[m] ?? {}), lightId: m }, ctx);
      }),
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length) throw new Error(`${failed.length} of ${targets.length} members failed: ${(failed[0]!.reason as Error).message}`);
  },
};
