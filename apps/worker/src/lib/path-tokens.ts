// span fields that hold the address of a request
const ADDRESS_FIELDS = ['url.full', 'url.path', 'sentry.segment.name'];

/** Heartbeat and unsubscribe links carry their token in the path, which Sentry's own filters leave as it is. */
export function hidePathTokens(attributes: Record<string, unknown>): Record<string, unknown> {
  const filtered = { ...attributes };
  for (const field of ADDRESS_FIELDS) {
    const address = filtered[field];
    if (typeof address === 'string') {
      filtered[field] = address.replace(/\/(ping|unsubscribe)\/[^/?#]+/, '/$1/[Filtered]');
    }
  }
  return filtered;
}
