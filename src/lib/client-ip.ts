/**
 * The client IP for per-IP rate limits and cooldowns. Forwarding headers are only trusted where a proxy we control
 * sets them: on Vercel the edge overwrites x-real-ip / x-forwarded-for with the real client address. Anywhere else a
 * client can send any value it likes and get a fresh limit per request, so unless TRUST_PROXY_HEADERS=true (set it
 * when self-hosting behind a proxy that overwrites these headers) every request shares one bucket: limits then hold
 * globally instead of not at all.
 */
const UNTRUSTED = 'untrusted-proxy';

export function clientIp(headers: Headers): string {
  if (!process.env.VERCEL && process.env.TRUST_PROXY_HEADERS !== 'true') return UNTRUSTED;
  const ip = headers.get('x-real-ip')?.trim() || headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return ip || UNTRUSTED;
}
