/** @jest-environment node */
import { clientAddress } from '../client-address';

test('Railway quotas ignore client-supplied Vercel and leading forwarding headers', () => {
  const previous = process.env;
  process.env = { ...previous, RAILWAY_SERVICE_ID: 'web' };
  try {
    const headers = new Headers({
      'x-vercel-forwarded-for': '192.0.2.1',
      'x-forwarded-for': '192.0.2.2, 203.0.113.4',
    });
    expect(clientAddress(headers)).toBe('203.0.113.4');
    headers.delete('x-forwarded-for');
    expect(clientAddress(headers)).toBe('unknown');
  } finally {
    process.env = previous;
  }
});
