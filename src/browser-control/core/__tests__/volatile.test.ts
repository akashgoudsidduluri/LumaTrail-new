import { describe, expect, it } from 'vitest';
import { stripVolatile } from '../perception/volatile';

describe('stripVolatile', () => {
  it('removes countdowns and clocks, keeps record identity', () => {
    expect(stripVolatile('occiam Earbuds Rs. 949 Deal ends in 02:14:33')).toBe('occiam Earbuds Rs. 949 Deal');
    expect(stripVolatile('SPARX sneakers Rs. 724')).toBe('SPARX sneakers Rs. 724');
    expect(stripVolatile('Sale 2h 14m left shoes')).toBe('Sale shoes');
    // Identity times/durations are not countdowns (.30.2 eval).
    expect(stripVolatile('Slot 10:30 with Dr Rao')).toContain('10:30');
    expect(stripVolatile('Flight 2h 30m non-stop')).toContain('2h');
    expect(stripVolatile('Deal ends in 02:14:33 shoes')).not.toContain('02:14');
  });
});
