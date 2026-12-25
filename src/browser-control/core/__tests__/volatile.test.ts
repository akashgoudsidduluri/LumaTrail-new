import { describe, expect, it } from 'vitest';
import { stripVolatile } from '../perception/volatile';

describe('stripVolatile', () => {
  it('removes countdowns and clocks, keeps record identity', () => {
    expect(stripVolatile('occiam Earbuds Rs. 949 Deal ends in 02:14:33')).toBe('occiam Earbuds Rs. 949 Deal');
    expect(stripVolatile('SPARX sneakers Rs. 724')).toBe('SPARX sneakers Rs. 724');
    expect(stripVolatile('Sale 2h 14m left shoes')).toBe('Sale shoes');
  });
});
