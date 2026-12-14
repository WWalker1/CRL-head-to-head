// Only Vercel can vouch for its provider-specific header. Railway appends
// the connecting client to X-Forwarded-For at the public edge.
export function clientAddress(headers: Headers) {
  const forwarded = headers.get('x-forwarded-for');
  const chain = process.env.RAILWAY_SERVICE_ID
    ? forwarded
    : headers.get('x-vercel-forwarded-for') || forwarded;
  return chain?.split(',').at(-1)?.trim() || 'unknown';
}
