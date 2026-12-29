/** Header only: a key in the URL ends up in request logs. An unset secret lets nobody in. */
export function isAdminKey(authorization: string | undefined, secret: string | undefined): boolean {
  return Boolean(secret) && authorization === `Bearer ${secret}`;
}
